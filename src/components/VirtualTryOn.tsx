import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Camera, Loader2, Minus, Plus, ScanFace, SwitchCamera, X } from "lucide-react";
import type { ImageSegmenter, NormalizedLandmark, PoseLandmarker } from "@mediapipe/tasks-vision";
import {
  POSE_MODEL_URL,
  SEGMENT_MODEL_URL,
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

/** The next pair of points down the body: hips below the shoulders, knees below the hips. */
const NEXT = { top: { a: 23, b: 24 }, bottom: { a: 25, b: 26 } } as const;

type Fit = {
  /** Midpoint of the shoulders (top) or hips (bottoms), on screen. */
  x: number;
  y: number;
  /** Width between those two points. Shrinks when the shopper turns sideways. */
  span: number;
  /** Down the body to the next pair (hips or knees), or null when that pair isn't in view. */
  len: number | null;
  /** Tilt of the body. */
  angle: number;
};

/** Where to draw the garment this frame, or null when the needed body points aren't in view. */
function fitFrom(
  pose: NormalizedLandmark[] | null,
  kind: TryOnGarment["kind"],
  W: number,
  H: number,
  mirror: boolean,
): Fit | null {
  if (!pose) return null;
  const f = FIT[kind];
  const pa = pose[f.a];
  const pb = pose[f.b];
  if (!pa || !pb) return null;
  const seen = (p: NormalizedLandmark | undefined): p is NormalizedLandmark =>
    !!p && (p.visibility ?? 1) > 0.5;
  if (!seen(pa) || !seen(pb)) return null;
  const sx = (p: NormalizedLandmark) => (mirror ? 1 - p.x : p.x) * W;
  const ax = sx(pa);
  const bx = sx(pb);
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
  const x = (ax + bx) / 2;
  const y = (ay + by) / 2;

  const n = NEXT[kind];
  const na = pose[n.a];
  const nb = pose[n.b];
  let len: number | null = null;
  let angle = Math.atan2(dy, dx);
  if (seen(na) && seen(nb)) {
    const ex = (sx(na) + sx(nb)) / 2 - x;
    const ey = ((na.y + nb.y) / 2) * H - y;
    const l = Math.hypot(ex, ey);
    if (l > H * 0.05 && ey > 0) {
      len = l;
      // The body's own up-down line stays steady when the shoulder line
      // foreshortens as the shopper turns.
      angle = Math.atan2(ey, ex) - Math.PI / 2;
    }
  }
  if (span < W * 0.02 && !len) return null;
  return { x, y, span, len, angle };
}

/**
 * Which way the body faces, from the left/right order of the shoulders (and
 * hips): in the camera's own, unmirrored picture someone facing it has their
 * left shoulder on the right; from behind, the tracker swaps the sides.
 * Scaled by body length, which doesn't change as they turn: about +1 square
 * to the camera, +0.3 side-on, -0.6 from behind. Null when not in view.
 */
function bodyFacing(pose: NormalizedLandmark[], W: number, len: number): number | null {
  const seen = (i: number) => (pose[i]?.visibility ?? 0) > 0.5;
  const sh = seen(11) && seen(12) ? (pose[11].x - pose[12].x) * W : null;
  const hip = seen(23) && seen(24) ? (pose[23].x - pose[24].x) * W : null;
  if (!len || (sh === null && hip === null)) return null;
  // One pair out of view: shoulders are about 0.65 of the two together, hips 0.35.
  const d = sh === null ? (hip ?? 0) * 2.8 : hip === null ? sh * 1.55 : sh + hip;
  return d / len;
}

/**
 * Back to the camera? The body's left/right order says so even while the
 * shopper looks back over their shoulder at the screen (face in view). Side-on
 * the order is unclear, and the face check decides.
 */
function turnedAway(facing: number | null, faceAway: boolean | null): boolean | null {
  if (facing !== null && facing < -0.15) return true;
  if (faceAway === true) return true;
  if (facing !== null && facing > 0.15) return false;
  return faceAway;
}

/**
 * Whether the head shows a face, from the segmentation: from behind, the
 * head is hair (or dark, read as background) with no face. True when no face
 * is found, null when there's no clear head in view.
 */
function facingAway(
  mask: SegMask,
  pose: NormalizedLandmark[],
  W: number,
  H: number,
): boolean | null {
  const l = pose[11];
  const r = pose[12];
  if (!l || !r) return null;
  // Shoulder width in frame-height units, so the head box is square on screen.
  const span = (Math.abs(l.x - r.x) * W) / H;
  const sy = (l.y + r.y) / 2;
  const cx = (l.x + r.x) / 2;
  const reach = Math.max(span, 0.08);
  // The head sits above the shoulders, within about a shoulder-width.
  const top = sy - reach * 1.3;
  const bottom = sy - reach * 0.15;
  // Close to the camera the top of the head is often cut off; the part in
  // view still tells, unless most of it is out of frame.
  if (bottom - Math.max(0, top) < (bottom - top) * 0.35) return null;
  const half = (reach * 0.55 * H) / W;
  const x0 = Math.max(0, Math.floor(mask.toX(cx - half)));
  const x1 = Math.min(mask.w, Math.ceil(mask.toX(cx + half)));
  const y0 = Math.max(0, Math.floor(mask.toY(Math.max(0, top))));
  const y1 = Math.min(mask.h, Math.ceil(mask.toY(bottom)));
  if (x1 <= x0 || y1 <= y0) return null;
  const area = (x1 - x0) * (y1 - y0);
  let hair = 0;
  let face = 0;
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      const c = mask.data[y * mask.w + x];
      if (c === 1) hair++;
      else if (c === 3) face++;
    }
  // A face in view (hood up or not) means facing the camera.
  if (face > area * 0.02 && face >= hair * 0.12) return false;
  if (hair > area * 0.03) return face < hair * 0.12;
  // No face and little hair: the back of a head in dim light reads as
  // background, or as clothes (a hood, dark hair). From the front, the face
  // is always found, so no face means turned away.
  return face < area * 0.005;
}

/**
 * The live clothing mask. It's computed on a square crop around the shopper
 * (the segmentation model is made for close-up selfies, so on a wide webcam
 * frame with the person small in it, it finds almost nothing). `toX`/`toY`
 * map a 0..1 frame position to mask pixels; `rect` is the crop in frame pixels.
 */
type SegMask = {
  data: Uint8Array;
  w: number;
  h: number;
  rect: { x: number; y: number; size: number };
  toX: (fx: number) => number;
  toY: (fy: number) => number;
};

/** A square around the person (frame pixels), with room for hair and hands. */
function personSquare(pose: NormalizedLandmark[], W: number, H: number) {
  let x0 = 1;
  let x1 = 0;
  let y0 = 1;
  let y1 = 0;
  for (const p of pose) {
    if ((p.visibility ?? 1) < 0.3) continue;
    x0 = Math.min(x0, p.x);
    x1 = Math.max(x1, p.x);
    y0 = Math.min(y0, p.y);
    y1 = Math.max(y1, p.y);
  }
  if (x1 <= x0 || y1 <= y0) return null;
  // Landmarks stop at the eyes and wrists: add the top of the head and some margin.
  const nose = pose[0];
  const sh = pose[11] && pose[12] ? (pose[11].y + pose[12].y) / 2 : null;
  if (nose && sh !== null) y0 = Math.min(y0, nose.y - (sh - nose.y) * 1.1);
  const side = Math.max((x1 - x0) * W, (y1 - y0) * H, H * 0.3) * 1.2;
  return { x: ((x0 + x1) / 2) * W - side / 2, y: ((y0 + y1) / 2) * H - side / 2, size: side };
}

/** Live clothing segmentation, used to tone down what the shopper is wearing. */
let liveSegmenterPromise: Promise<ImageSegmenter> | null = null;
function loadLiveSegmenter(): Promise<ImageSegmenter> {
  if (!liveSegmenterPromise) {
    liveSegmenterPromise = (async () => {
      const { vision, fileset } = await loadVision();
      const make = (delegate: "GPU" | "CPU") =>
        vision.ImageSegmenter.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: SEGMENT_MODEL_URL, delegate },
          runningMode: "VIDEO",
          outputCategoryMask: true,
          outputConfidenceMasks: false,
        });
      try {
        return await make("GPU");
      } catch {
        return await make("CPU");
      }
    })();
    liveSegmenterPromise.catch(() => {
      liveSegmenterPromise = null;
    });
  }
  return liveSegmenterPromise;
}

const CLOTHES = 4; // selfie_multiclass category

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
  const backImgRef = useRef<PreparedGarment | null>(null);
  const segmenterRef = useRef<ImageSegmenter | null>(null);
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

  // The back view, for when the shopper turns around. Optional: the front stays if it fails.
  useEffect(() => {
    let alive = true;
    backImgRef.current = null;
    if (garment.backImageUrl)
      prepareGarment(garment.backImageUrl, garment.kind)
        .then((prepared) => {
          // Only a cut-out that found the model's body can be lined up.
          if (alive && prepared.anchor) backImgRef.current = prepared;
        })
        .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [garment.backImageUrl, garment.kind]);

  const start = useCallback(
    async (facing: Facing) => {
      setError("");
      setPhase("starting");
      if (!navigator.mediaDevices?.getUserMedia) {
        setError("This browser can't open the camera here. Try the latest Chrome or Safari.");
        setPhase("error");
        return;
      }
      // Fetch the tracker and the clothes detector while the camera permission prompt is up.
      const tracker = loadLandmarker();
      // Optional: without it the shopper's own clothes just aren't toned down.
      const segmenter = loadLiveSegmenter().catch(() => null);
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
        const lm = await tracker;
        void segmenter.then((seg) => {
          if (seg) segmenterRef.current = seg;
        });
        // Give the clothes detector a moment, so the piece doesn't first
        // appear over the shopper's own top; on a slow line it joins later.
        await Promise.race([segmenter, new Promise((r) => window.setTimeout(r, 6000))]);
        landmarkerRef.current = lm;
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
    const s = { x: 0, y: 0, span: 0, len: 0, angle: 0, init: false };
    /** Body length per unit of span, learned while both are in view, for when the hips leave the frame. */
    let ratio = 0;
    /** 0..1, how sure we are the shopper has turned away (switches with some hysteresis). */
    let backScore = 0;
    let showingBack = false;

    // The shopper's own clothes, from live segmentation, at the mask's size.
    let frame = 0;
    /** Milliseconds one segmentation takes (smoothed); slow devices skip every other frame. */
    let segCost = 0;
    let clothesMask: SegMask | null = null;
    const SEG_SIZE = 384;
    const segCanvas = document.createElement("canvas");
    segCanvas.width = segCanvas.height = SEG_SIZE;
    const maskCanvas = document.createElement("canvas");
    const layer = document.createElement("canvas");
    let maskPixels: ImageData | null = null;

    /**
     * Greys and darkens what the shopper is wearing around the garment (a
     * green hoodie's sleeves and hood, say), so the piece reads as the outfit
     * instead of sitting on top of a clash of colours. Only on the part of the
     * body the garment is for: a top leaves trousers alone, and vice versa.
     */
    const toneDown = (
      ctx: CanvasRenderingContext2D,
      W: number,
      H: number,
      mirror: boolean,
      kind: TryOnGarment["kind"],
      p: NormalizedLandmark[] | null,
    ) => {
      if (!clothesMask || !p) return;
      const { data, w, h, toX, toY, rect } = clothesMask;
      if (maskCanvas.width !== w || maskCanvas.height !== h) {
        maskCanvas.width = layer.width = w;
        maskCanvas.height = layer.height = h;
        maskPixels = null;
      }
      const mctx = maskCanvas.getContext("2d");
      const lctx = layer.getContext("2d");
      if (!mctx || !lctx) return;
      maskPixels ??= mctx.createImageData(w, h);
      const px = maskPixels.data;

      const vis = (i: number) => (p[i]?.visibility ?? 0) > 0.5;
      const shoulderY = vis(11) && vis(12) ? (p[11].y + p[12].y) / 2 : null;
      const hipY = vis(23) && vis(24) ? (p[23].y + p[24].y) / 2 : null;
      const torso = shoulderY !== null && hipY !== null ? hipY - shoulderY : 0.25;
      // Rows (0..1 of the frame) to tone down.
      let from = 0;
      let to = 1;
      if (kind === "top") to = hipY !== null ? hipY + torso * 0.3 : 1;
      else from = hipY !== null ? hipY - torso * 0.25 : shoulderY !== null ? shoulderY + torso : 0;
      // Above the shoulders (a hood) down to `to`, and no further out to the
      // sides than arms reach: the segmenter sometimes calls a plain wall "clothes".
      if (kind === "top" && shoulderY !== null) from = Math.max(0, shoulderY - torso * 0.6);
      const r0 = Math.max(0, Math.floor(toY(from)));
      const r1 = Math.min(h, Math.ceil(toY(to)));
      const ref = kind === "top" ? [11, 12] : [23, 24];
      let c0 = 0;
      let c1 = w;
      if (vis(ref[0]) && vis(ref[1])) {
        const cx = (p[ref[0]].x + p[ref[1]].x) / 2;
        const half = Math.max(
          Math.abs(p[ref[0]].x - p[ref[1]].x) * 1.4,
          (torso * 0.9 * H) / W, // torso is in frame-height units
        );
        c0 = Math.max(0, Math.floor(toX(cx - half)));
        c1 = Math.min(w, Math.ceil(toX(cx + half)));
      }
      // Never the head: from behind, or with dark hair, the segmenter can
      // call it clothes. An oval around it (the tracker places the nose even
      // from behind) keeps it out; a hood around the neck is below it.
      let hx = 0;
      let hy = 0;
      let rx = 0;
      let ry = 0;
      if (kind === "top" && p[0] && vis(11) && vis(12)) {
        const headHalf = Math.max(Math.abs(p[11].x - p[12].x) * 0.3, (torso * 0.22 * H) / W);
        hx = toX(p[0].x);
        hy = toY(p[0].y);
        rx = ((headHalf * W) / rect.size) * w;
        ry = rx * 1.35;
      }
      for (let y = 0; y < h; y++) {
        const inRows = y >= r0 && y < r1;
        const dy = ry ? (y - hy) / ry : 2;
        for (let x = 0, i = y * w; x < w; x++, i++) {
          const dx = rx ? (x - hx) / rx : 2;
          px[i * 4 + 3] =
            inRows && x >= c0 && x < c1 && data[i] === CLOTHES && dx * dx + dy * dy > 1 ? 255 : 0;
        }
      }
      mctx.putImageData(maskPixels, 0, 0);

      const paint = (color: string, op: GlobalCompositeOperation, alpha: number) => {
        lctx.globalCompositeOperation = "source-over";
        lctx.clearRect(0, 0, w, h);
        lctx.drawImage(maskCanvas, 0, 0);
        lctx.globalCompositeOperation = "source-in";
        lctx.fillStyle = color;
        lctx.fillRect(0, 0, w, h);
        ctx.save();
        if (mirror) {
          ctx.translate(W, 0);
          ctx.scale(-1, 1);
        }
        ctx.globalCompositeOperation = op;
        ctx.globalAlpha = alpha;
        ctx.filter = `blur(${Math.max(1, W / 400)}px)`;
        ctx.drawImage(layer, rect.x, rect.y, rect.size, rect.size);
        ctx.restore();
      };
      paint("#808080", "saturation", 1); // drop the colour
      paint("#3a3a3a", "multiply", 0.9); // and darken it, keeping folds and shading
    };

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
        // Every camera frame, so the toning keeps up with moving arms;
        // every other frame where it's slow.
        const seg = segmenterRef.current;
        const sctx = segCanvas.getContext("2d");
        const square = pose ? personSquare(pose, W, H) : null;
        if (seg && sctx && square && frame++ % (segCost > 20 ? 2 : 1) === 0) {
          const t0 = performance.now();
          try {
            // Segment a close crop of the person, not the whole wide frame.
            sctx.clearRect(0, 0, SEG_SIZE, SEG_SIZE);
            sctx.drawImage(
              v,
              square.x,
              square.y,
              square.size,
              square.size,
              0,
              0,
              SEG_SIZE,
              SEG_SIZE,
            );
            const res = seg.segmentForVideo(segCanvas, performance.now());
            const m = res.categoryMask;
            if (m) {
              const mw = m.width;
              const mh = m.height;
              const { x, y, size } = square;
              clothesMask = {
                data: m.getAsUint8Array().slice(),
                w: mw,
                h: mh,
                rect: square,
                toX: (fx) => ((fx * W - x) / size) * mw,
                toY: (fy) => ((fy * H - y) / size) * mh,
              };
            }
            res.close?.();
          } catch {
            clothesMask = null;
          }
          segCost += (performance.now() - t0 - segCost) * 0.2;
        } else if (!pose) clothesMask = null;
      }

      const g = garmentRef.current;
      const fit = fitFrom(pose, g.kind, W, H, mirror);
      const now = performance.now();
      if (fit) toneDown(ctx, W, H, mirror, g.kind, pose);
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
      const facing = pose ? bodyFacing(pose, W, fit.len ?? s.len) : null;
      // Body length: measured, or (hips out of frame) estimated from the
      // shoulders, by a ratio learned while square to the camera.
      if (fit.len && fit.span > 0 && (facing === null || facing > 0.6))
        ratio = ratio ? ratio + (fit.len / fit.span - ratio) * 0.1 : fit.len / fit.span;
      const len = fit.len ?? (ratio ? fit.span * ratio : 0);
      if (!s.init) Object.assign(s, fit, { len, init: true });
      else {
        s.x += (fit.x - s.x) * SMOOTH;
        s.y += (fit.y - s.y) * SMOOTH;
        s.span += (fit.span - s.span) * SMOOTH;
        s.len += (len - s.len) * SMOOTH;
        s.angle += (fit.angle - s.angle) * SMOOTH;
      }
      const faceAway = clothesMask && pose ? facingAway(clothesMask, pose, W, H) : null;
      const away = turnedAway(facing, faceAway);
      if (away !== null) backScore += ((away ? 1 : 0) - backScore) * 0.25;
      if (!showingBack && backScore > 0.7) showingBack = true;
      else if (showingBack && backScore < 0.3) showingBack = false;
      const art = (showingBack && backImgRef.current) || img;

      const size = g.scale * userScaleRef.current;
      // Offsets are in spans (shoulder or hip width facing the camera); derive
      // that from body length when known, which doesn't shrink as they turn.
      const unit = s.len ? s.len / (g.kind === "top" ? 1.4 : 2.4) : s.span;
      ctx.save();
      ctx.translate(s.x, s.y);
      ctx.rotate(s.angle);
      // A soft shadow so the piece sits on the body rather than floating over it.
      ctx.shadowColor = "rgba(0,0,0,0.35)";
      ctx.shadowBlur = unit * 0.08;
      ctx.shadowOffsetY = unit * 0.03;
      if (art.anchor) {
        // Line the model's shoulders (or hips) in the photo up with the shopper's.
        const { a, b } = art.anchor;
        const mSpan = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        let kx = s.span / mSpan;
        let ky = kx;
        if (art.length && s.len) {
          // Height from body length; width from shoulder span, which narrows
          // naturally as they turn, but never so far the piece becomes a sliver.
          ky = s.len / art.length;
          // Side-on, a body is still over half as wide as from the front.
          kx = Math.min(ky * 1.3, Math.max(ky * 0.6, kx));
        }
        ctx.translate(0, g.offset * unit);
        ctx.rotate(-Math.atan2(b.y - a.y, b.x - a.x));
        ctx.scale(kx * size, ky * size);
        ctx.drawImage(art.source, -(a.x + b.x) / 2, -(a.y + b.y) / 2, art.width, art.height);
      } else {
        const f = FIT[g.kind];
        const dw = s.span * f.width * size;
        const dh = (dw * art.height) / art.width;
        ctx.drawImage(art.source, -dw / 2, (g.offset - f.lift) * s.span, dw, dh);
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
          className={`absolute inset-0 h-full w-full object-contain transition-opacity duration-500 ${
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
