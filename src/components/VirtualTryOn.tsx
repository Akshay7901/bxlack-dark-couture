import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Camera, Loader2, Minus, Plus, ScanFace, SwitchCamera, X } from "lucide-react";
import type { NormalizedLandmark, PoseLandmarker } from "@mediapipe/tasks-vision";
import {
  POSE_MODEL_URL,
  loadVision,
  prepareGarment,
  type PreparedGarment,
} from "@/lib/garmentCutout";
import type { TryOnGarment } from "@/lib/tryon";

/**
 * Live virtual try-on. The shopper's camera feed is shown on a canvas and a
 * body tracker (MediaPipe Pose, running on the device) finds their shoulders
 * and hips each frame; only the garment (the model in the product photo is
 * cut away, see garmentCutout) is drawn over them, following position, size
 * and tilt. No frame leaves the browser.
 */

/**
 * For garment images without a person in them (flat cut-outs): how the image
 * sits on the tracked points. `width`: drawn width as a multiple of the
 * shoulder (or hip) span. `lift`: how far the top edge of the image sits
 * above that line, in spans: a collar rises above the shoulder joints, a
 * waistband above the hip joints. Photos of a model need neither: the
 * model's own shoulders/hips are lined up with the shopper's.
 */
const FIT = {
  top: { a: 11, b: 12, width: 2.15, lift: 0.18 },
  bottom: { a: 23, b: 24, width: 2.5, lift: 0.5 },
} as const;

const SMOOTH = 0.4; // 0..1, higher follows faster, lower is steadier
const LOST_HINT_MS = 700;
const USER_SCALE_STEP = 0.05;

/** One tracker for the whole visit: the model is a few MB, so reopen instantly. */
let landmarkerPromise: Promise<PoseLandmarker> | null = null;
function loadLandmarker(): Promise<PoseLandmarker> {
  if (!landmarkerPromise) {
    landmarkerPromise = (async () => {
      const { vision, fileset } = await loadVision();
      const make = (delegate: "GPU" | "CPU") =>
        vision.PoseLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: POSE_MODEL_URL, delegate },
          runningMode: "VIDEO",
          numPoses: 1,
        });
      try {
        return await make("GPU");
      } catch {
        return await make("CPU");
      }
    })();
    // Let a later attempt retry after a failed download.
    landmarkerPromise.catch(() => {
      landmarkerPromise = null;
    });
  }
  return landmarkerPromise;
}

type Phase = "intro" | "starting" | "live" | "error";
type Facing = "user" | "environment";

function cameraError(e: unknown): string {
  const name = e instanceof DOMException ? e.name : "";
  if (name === "NotAllowedError" || name === "SecurityError")
    return "Camera access was blocked. Allow the camera for this site in your browser settings, then try again.";
  if (name === "NotFoundError" || name === "OverconstrainedError")
    return "No camera was found on this device.";
  if (name === "NotReadableError" || name === "AbortError")
    return "Your camera is in use by another app. Close it and try again.";
  return "The camera couldn't be started. Please try again.";
}

/** Where to draw the garment this frame, or null when the needed body points aren't in view. */
function fitFrom(
  pose: NormalizedLandmark[] | null,
  kind: TryOnGarment["kind"],
  W: number,
  H: number,
  mirror: boolean,
): { x: number; y: number; span: number; angle: number } | null {
  if (!pose) return null;
  const f = FIT[kind];
  const pa = pose[f.a];
  const pb = pose[f.b];
  if (!pa || !pb) return null;
  const seen = (p: NormalizedLandmark) => (p.visibility ?? 1) > 0.5;
  if (!seen(pa) || !seen(pb)) return null;
  const ax = (mirror ? 1 - pa.x : pa.x) * W;
  const bx = (mirror ? 1 - pb.x : pb.x) * W;
  const ay = pa.y * H;
  const by = pb.y * H;
  let dx = bx - ax;
  let dy = by - ay;
  // Measure the tilt left-to-right on screen, whichever side each point is on.
  if (dx < 0) {
    dx = -dx;
    dy = -dy;
  }
  const span = Math.hypot(dx, dy);
  if (span < W * 0.04) return null;
  return { x: (ax + bx) / 2, y: (ay + by) / 2, span, angle: Math.atan2(dy, dx) };
}

export function VirtualTryOn({
  garment,
  productName,
  onClose,
  onAddToCart,
  addLabel,
}: {
  garment: TryOnGarment;
  productName: string;
  onClose: () => void;
  onAddToCart?: () => void;
  addLabel?: string;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const landmarkerRef = useRef<PoseLandmarker | null>(null);
  const garmentImgRef = useRef<PreparedGarment | null>(null);
  const facingRef = useRef<Facing>("user");
  const userScaleRef = useRef(1);
  const garmentRef = useRef(garment);
  garmentRef.current = garment;

  const [phase, setPhase] = useState<Phase>("intro");
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false); // tracker + garment loaded
  const [tracking, setTracking] = useState(true);
  const [canFlip, setCanFlip] = useState(false);
  const [userScale, setUserScale] = useState(1);
  const [flash, setFlash] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [preview, setPreview] = useState("");
  const [garmentReady, setGarmentReady] = useState(false);
  useEffect(() => setMounted(true), []);

  const stopStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }, []);

  // Esc closes; the page behind doesn't scroll; the camera always turns off on close.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
      stopStream();
    };
  }, [onClose, stopStream]);

  // The garment, cut out of its photo; redone if the Studio preview changes it.
  useEffect(() => {
    let alive = true;
    garmentImgRef.current = null;
    setGarmentReady(false);
    prepareGarment(garment.imageUrl, garment.kind)
      .then((prepared) => {
        if (!alive) return;
        garmentImgRef.current = prepared;
        setPreview(prepared.preview);
        setGarmentReady(true);
      })
      .catch(() => {
        if (!alive) return;
        setError("This piece's try-on image couldn't be loaded. Please try again later.");
        setPhase("error");
      });
    return () => {
      alive = false;
    };
  }, [garment.imageUrl, garment.kind]);

  const start = useCallback(
    async (facing: Facing) => {
      setError("");
      setPhase("starting");
      if (!navigator.mediaDevices?.getUserMedia) {
        setError("This browser can't open the camera here. Try the latest Chrome or Safari.");
        setPhase("error");
        return;
      }
      // Fetch the tracker while the camera permission prompt is up.
      const tracker = loadLandmarker();
      try {
        stopStream();
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        });
        streamRef.current = stream;
        facingRef.current = facing;
        const v = videoRef.current;
        if (!v) return;
        v.srcObject = stream;
        await v.play().catch(() => undefined);
        setPhase("live");
        navigator.mediaDevices
          .enumerateDevices()
          .then((d) => setCanFlip(d.filter((x) => x.kind === "videoinput").length > 1))
          .catch(() => undefined);
      } catch (e) {
        stopStream();
        setError(cameraError(e));
        setPhase("error");
        return;
      }
      try {
        landmarkerRef.current = await tracker;
        setReady(true);
      } catch {
        setError("The fitting tool couldn't load. Check your connection and try again.");
        stopStream();
        setPhase("error");
      }
    },
    [stopStream],
  );

  // Draw loop while the camera is live.
  useEffect(() => {
    if (phase !== "live") return;
    let raf = 0;
    let lastVideoTime = -1;
    let pose: NormalizedLandmark[] | null = null;
    let lostAt = performance.now();
    let shownTracking = true;
    const s = { x: 0, y: 0, span: 0, angle: 0, init: false };

    const loop = () => {
      raf = requestAnimationFrame(loop);
      const v = videoRef.current;
      const c = canvasRef.current;
      if (!v || !c || v.readyState < 2 || !v.videoWidth) return;
      const W = v.videoWidth;
      const H = v.videoHeight;
      if (c.width !== W) c.width = W;
      if (c.height !== H) c.height = H;
      const ctx = c.getContext("2d");
      if (!ctx) return;
      const mirror = facingRef.current === "user";

      // The camera frame, mirrored for the front camera so it moves like a mirror.
      ctx.save();
      if (mirror) {
        ctx.translate(W, 0);
        ctx.scale(-1, 1);
      }
      ctx.drawImage(v, 0, 0, W, H);
      ctx.restore();

      const tracker = landmarkerRef.current;
      const img = garmentImgRef.current;
      if (!tracker || !img) return;
      if (v.currentTime !== lastVideoTime) {
        lastVideoTime = v.currentTime;
        try {
          pose = tracker.detectForVideo(v, performance.now()).landmarks[0] ?? null;
        } catch {
          pose = null;
        }
      }

      const g = garmentRef.current;
      const fit = fitFrom(pose, g.kind, W, H, mirror);
      const now = performance.now();
      if (!fit) {
        s.init = false;
        if (shownTracking && now - lostAt > LOST_HINT_MS) {
          shownTracking = false;
          setTracking(false);
        }
        return;
      }
      lostAt = now;
      if (!shownTracking) {
        shownTracking = true;
        setTracking(true);
      }
      if (!s.init) Object.assign(s, fit, { init: true });
      else {
        s.x += (fit.x - s.x) * SMOOTH;
        s.y += (fit.y - s.y) * SMOOTH;
        s.span += (fit.span - s.span) * SMOOTH;
        s.angle += (fit.angle - s.angle) * SMOOTH;
      }

      const size = g.scale * userScaleRef.current;
      ctx.save();
      ctx.translate(s.x, s.y);
      ctx.rotate(s.angle);
      // A soft shadow so the piece sits on the body rather than floating over it.
      ctx.shadowColor = "rgba(0,0,0,0.35)";
      ctx.shadowBlur = s.span * 0.08;
      ctx.shadowOffsetY = s.span * 0.03;
      if (img.anchor) {
        // Line the model's shoulders (or hips) in the photo up with the shopper's.
        const { a, b } = img.anchor;
        const mSpan = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        const k = (s.span / mSpan) * size;
        ctx.translate(0, g.offset * s.span);
        ctx.rotate(-Math.atan2(b.y - a.y, b.x - a.x));
        ctx.scale(k, k);
        ctx.drawImage(img.source, -(a.x + b.x) / 2, -(a.y + b.y) / 2, img.width, img.height);
      } else {
        const f = FIT[g.kind];
        const dw = s.span * f.width * size;
        const dh = (dw * img.height) / img.width;
        ctx.drawImage(img.source, -dw / 2, (g.offset - f.lift) * s.span, dw, dh);
      }
      ctx.restore();
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [phase]);

  const changeScale = (d: number) => {
    const next = Math.min(1.4, Math.max(0.7, +(userScaleRef.current + d).toFixed(2)));
    userScaleRef.current = next;
    setUserScale(next);
  };

  const flip = () => {
    setReady(false);
    void start(facingRef.current === "user" ? "environment" : "user");
  };

  const savePhoto = () => {
    const c = canvasRef.current;
    if (!c) return;
    setFlash(true);
    window.setTimeout(() => setFlash(false), 180);
    try {
      c.toBlob((blob) => {
        if (!blob) return;
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `bxlack-try-on-${productName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.png`;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 2000);
      }, "image/png");
    } catch {
      // A canvas tainted by a cross-site image can't be saved; nothing else to do.
    }
  };

  const hint =
    garment.kind === "top"
      ? "Step back until your shoulders and waist are in the frame"
      : "Step back until your hips and knees are in the frame";

  const ctrl =
    "flex h-11 w-11 items-center justify-center rounded-full border border-white/25 bg-black/40 text-white backdrop-blur transition-colors hover:border-white disabled:opacity-40";

  if (!mounted) return null;
  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Virtual try-on: ${productName}`}
      className="fixed inset-0 z-[200] flex flex-col bg-noir text-white"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-4 px-5 py-4 sm:px-8">
        <div className="min-w-0">
          <p className="font-mono text-[10px] uppercase tracking-[0.32em] text-white/45">
            Virtual try-on
          </p>
          <p className="mt-1 truncate font-display text-[15px] uppercase tracking-[0.04em] sm:text-[17px]">
            {productName}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close try-on"
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-white/20 text-white/80 transition-colors hover:border-white hover:text-white"
        >
          <X size={18} />
        </button>
      </div>

      {/* Stage */}
      <div className="relative min-h-0 flex-1 overflow-hidden bg-black">
        {/* The raw feed stays invisible; the canvas shows it with the garment on top. */}
        <video
          ref={videoRef}
          playsInline
          muted
          className="pointer-events-none absolute left-0 top-0 h-px w-px opacity-0"
        />
        <canvas
          ref={canvasRef}
          className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-500 ${
            phase === "live" ? "opacity-100" : "opacity-0"
          }`}
        />
        <div
          aria-hidden
          className={`pointer-events-none absolute inset-0 bg-white transition-opacity duration-150 ${
            flash ? "opacity-70" : "opacity-0"
          }`}
        />

        {phase === "intro" ? (
          <div className="absolute inset-0 flex items-center justify-center overflow-y-auto p-6">
            <div className="flex w-full max-w-sm flex-col items-center text-center">
              <div className="relative flex h-40 w-40 items-center justify-center">
                <span className="absolute inset-0 rounded-full border border-white/10" />
                <span className="absolute inset-4 rounded-full border border-dashed border-white/15" />
                {preview ? (
                  <img src={preview} alt="" className="relative max-h-28 max-w-28 object-contain" />
                ) : (
                  <Loader2 size={18} className="relative animate-spin text-white/40" />
                )}
              </div>
              <h2 className="mt-6 font-display text-2xl uppercase tracking-[-0.01em]">
                See it on you
              </h2>
              <p className="mt-3 font-editorial text-[15px] leading-relaxed text-white/60">
                Turn on your camera and the {garment.kind === "top" ? "piece" : "fit"} follows you
                as you move.
              </p>
              <ul className="mt-5 space-y-1.5 font-mono text-[10px] uppercase tracking-[0.2em] text-white/45">
                <li>Stand 1.5–2 m back, facing the camera</li>
                <li>Good, even light works best</li>
                <li>Nothing is recorded or uploaded</li>
              </ul>
              <button
                type="button"
                onClick={() => void start("user")}
                className="mt-8 flex w-full items-center justify-center gap-2.5 border border-white bg-white py-[14px] font-mono text-[11px] uppercase tracking-[0.3em] text-black transition-colors hover:bg-transparent hover:text-white"
              >
                <Camera size={14} /> Turn on camera
              </button>
            </div>
          </div>
        ) : null}

        {phase === "starting" || (phase === "live" && !(ready && garmentReady)) ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <p className="flex items-center gap-2.5 rounded-full bg-black/60 px-4 py-2.5 font-mono text-[10px] uppercase tracking-[0.26em] text-white/80 backdrop-blur">
              <Loader2 size={13} className="animate-spin" />
              {phase === "starting" ? "Opening camera…" : "Getting the fit ready…"}
            </p>
          </div>
        ) : null}

        {phase === "live" && ready && garmentReady && !tracking ? (
          <div className="pointer-events-none absolute inset-x-0 top-5 flex justify-center px-5">
            <p className="flex items-center gap-2.5 rounded-full bg-black/65 px-4 py-2.5 text-center font-mono text-[10px] uppercase tracking-[0.2em] text-white/85 backdrop-blur">
              <ScanFace size={14} className="shrink-0" /> {hint}
            </p>
          </div>
        ) : null}

        {phase === "error" ? (
          <div className="absolute inset-0 flex items-center justify-center p-6">
            <div className="w-full max-w-sm text-center">
              <p className="font-display text-xl uppercase">Camera unavailable</p>
              <p className="mt-3 font-editorial text-[15px] leading-relaxed text-white/60">
                {error}
              </p>
              <button
                type="button"
                onClick={() => void start(facingRef.current)}
                className="mt-6 w-full border border-white/40 py-[13px] font-mono text-[11px] uppercase tracking-[0.3em] text-white transition-colors hover:border-white"
              >
                Try again
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {/* Controls */}
      {phase === "live" ? (
        <div className="flex flex-wrap items-center justify-center gap-x-6 gap-y-3 px-5 py-4 sm:justify-between sm:px-8">
          <div className="flex items-center gap-2">
            <button
              type="button"
              className={ctrl}
              onClick={() => changeScale(-USER_SCALE_STEP)}
              aria-label="Smaller"
              disabled={userScale <= 0.7}
            >
              <Minus size={15} />
            </button>
            <span className="w-14 text-center font-mono text-[10px] uppercase tracking-[0.2em] text-white/60">
              Size {Math.round(userScale * 100)}%
            </span>
            <button
              type="button"
              className={ctrl}
              onClick={() => changeScale(USER_SCALE_STEP)}
              aria-label="Bigger"
              disabled={userScale >= 1.4}
            >
              <Plus size={15} />
            </button>
          </div>

          <div className="flex items-center gap-3">
            {canFlip ? (
              <button type="button" className={ctrl} onClick={flip} aria-label="Switch camera">
                <SwitchCamera size={16} />
              </button>
            ) : null}
            <button
              type="button"
              onClick={savePhoto}
              disabled={!ready || !garmentReady}
              aria-label="Save a photo"
              className="flex h-14 w-14 items-center justify-center rounded-full border-2 border-white disabled:opacity-40"
            >
              <span className="h-11 w-11 rounded-full bg-white transition-transform active:scale-90" />
            </button>
          </div>

          {onAddToCart ? (
            <button
              type="button"
              onClick={onAddToCart}
              className="w-full border border-white bg-white px-6 py-[13px] font-mono text-[11px] uppercase tracking-[0.28em] text-black transition-colors hover:bg-transparent hover:text-white sm:w-auto"
            >
              {addLabel ?? "Add to cart"}
            </button>
          ) : (
            <span className="hidden w-[150px] sm:block" />
          )}
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
