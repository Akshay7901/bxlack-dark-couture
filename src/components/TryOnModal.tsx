import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ImagePlus, Loader2, RotateCcw, X } from "lucide-react";

/**
 * "Try it on": the shopper uploads a photo of themselves and our server
 * (/api/try-on) asks Photoroom's Virtual Try-On for an image of them wearing
 * this piece. The photo is never stored: it's sent once and only kept in this
 * browser tab's memory until the modal closes.
 */

const MAX_BYTES = 10 * 1024 * 1024;
const TYPES = ["image/jpeg", "image/png"];
/** Longest side sent to the server: keeps uploads well under hosting limits. */
const UPLOAD_PX = 2048;

type Step = "pick" | "loading" | "result" | "error";

/** Downscales to UPLOAD_PX (JPEG); upright even for phone photos with EXIF rotation. */
async function prepareUpload(file: File): Promise<Blob> {
  const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  const k = Math.min(1, UPLOAD_PX / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * k);
  c.height = Math.round(bmp.height * k);
  const ctx = c.getContext("2d");
  if (!ctx) return file;
  ctx.fillStyle = "#fff"; // transparent PNG areas become white, not black
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  return new Promise((resolve) => c.toBlob((b) => resolve(b ?? file), "image/jpeg", 0.9));
}

export function TryOnModal({
  productSlug,
  productName,
  productImage,
  onClose,
  onAddToCart,
  addLabel,
}: {
  productSlug: string;
  productName: string;
  productImage: string;
  onClose: () => void;
  /** Missing when the selected size is sold out. */
  onAddToCart?: () => void;
  addLabel?: string;
}) {
  const [step, setStep] = useState<Step>("pick");
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState("");
  const [result, setResult] = useState("");
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  // Esc closes; the page behind doesn't scroll; any request in flight is cancelled.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialogRef.current?.focus();
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
      abortRef.current?.abort();
    };
  }, [onClose]);

  // Object URLs are released as soon as they're replaced or the modal closes.
  useEffect(() => () => void (preview && URL.revokeObjectURL(preview)), [preview]);
  useEffect(() => () => void (result && URL.revokeObjectURL(result)), [result]);

  const choose = (f: File | undefined | null) => {
    if (!f) return;
    if (!TYPES.includes(f.type)) {
      setError("Please choose a JPG or PNG photo.");
      return;
    }
    if (f.size > MAX_BYTES) {
      setError("That photo is over 10 MB. Please choose a smaller one.");
      return;
    }
    setError("");
    setFile(f);
    setPreview(URL.createObjectURL(f));
  };

  const generate = async () => {
    if (!file || !consent) return;
    setStep("loading");
    setError("");
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const body = new FormData();
      body.append("photo", await prepareUpload(file), "photo.jpg");
      body.append("product", productSlug);
      body.append("consent", "yes");
      const res = await fetch("/api/try-on", { method: "POST", body, signal: ctrl.signal });
      if (!res.ok) {
        const j = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(j?.error ?? "We couldn't create your try-on. Please try again.");
      }
      setResult(URL.createObjectURL(await res.blob()));
      setStep("result");
    } catch (e) {
      if (ctrl.signal.aborted) return;
      setError(
        e instanceof Error && e.message !== "Failed to fetch"
          ? e.message
          : "Connection lost. Please try again.",
      );
      setStep("error");
    }
  };

  /** Back to the start, forgetting the photo and the result. */
  const tryAnother = () => {
    setFile(null);
    setPreview("");
    setResult("");
    setError("");
    setStep("pick");
    if (inputRef.current) inputRef.current.value = "";
  };

  const primary =
    "flex w-full items-center justify-center gap-2.5 border border-white bg-white py-[14px] font-mono text-[11px] uppercase tracking-[0.3em] text-black transition-colors hover:bg-transparent hover:text-white disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-white disabled:hover:text-black";
  const secondary =
    "flex w-full items-center justify-center gap-2.5 border border-white/30 py-[13px] font-mono text-[11px] uppercase tracking-[0.3em] text-white/75 transition-colors hover:border-white hover:text-white";

  return createPortal(
    <div
      className="fixed inset-0 z-[200] flex items-end justify-center bg-black/80 backdrop-blur-sm sm:items-center sm:p-6"
      onMouseDown={(e) => e.target === e.currentTarget && step !== "loading" && onClose()}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={`Try on ${productName}`}
        className="relative flex max-h-[100dvh] w-full max-w-[920px] flex-col overflow-y-auto border border-white/10 bg-noir text-white outline-none sm:max-h-[92vh]"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-4 border-b border-white/10 px-5 py-4 sm:px-7">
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

        <div className="grid gap-6 p-5 sm:grid-cols-2 sm:gap-8 sm:p-7">
          {/* Left: the photo (or the result) */}
          <div className="relative h-[42vh] w-full overflow-hidden border sm:h-auto sm:aspect-[3/4] border-white/10 bg-black">
            {step === "result" && result ? (
              <img
                src={result}
                alt={`You wearing the ${productName}`}
                className="h-full w-full object-contain"
              />
            ) : preview ? (
              <>
                <img
                  src={preview}
                  alt="Your photo"
                  className={`h-full w-full object-contain transition-opacity duration-500 ${
                    step === "loading" ? "opacity-30" : "opacity-100"
                  }`}
                />
                {step === "loading" ? (
                  <div
                    className="absolute inset-0 flex flex-col items-center justify-center gap-4 px-6 text-center"
                    role="status"
                    aria-live="polite"
                  >
                    <Loader2 size={26} className="animate-spin text-white/80" />
                    <p className="font-mono text-[10px] uppercase tracking-[0.28em] text-white/80">
                      Dressing you in the piece…
                    </p>
                    <p className="font-editorial text-[14px] text-white/50">
                      This usually takes 10–30 seconds.
                    </p>
                  </div>
                ) : null}
              </>
            ) : (
              <label
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragging(false);
                  choose(e.dataTransfer.files[0]);
                }}
                className={`flex h-full w-full cursor-pointer flex-col items-center justify-center gap-4 border border-dashed px-6 text-center transition-colors ${
                  dragging ? "border-white bg-white/5" : "border-white/20 hover:border-white/50"
                }`}
              >
                <ImagePlus size={28} className="text-white/60" />
                <span className="font-mono text-[11px] uppercase tracking-[0.28em] text-white/85">
                  Upload your photo
                </span>
                <span className="font-editorial text-[14px] leading-relaxed text-white/50">
                  JPG or PNG, up to 10 MB.
                  <br />
                  Drop it here or tap to choose.
                </span>
                <input
                  ref={inputRef}
                  type="file"
                  accept="image/jpeg,image/png"
                  className="sr-only"
                  onChange={(e) => choose(e.target.files?.[0])}
                />
              </label>
            )}
          </div>

          {/* Right: steps and actions */}
          <div className="flex flex-col">
            {step === "result" ? (
              <>
                <h2 className="font-display text-2xl uppercase tracking-[-0.01em]">Your look</h2>
                <p className="mt-3 font-editorial text-[15px] leading-relaxed text-white/60">
                  A preview made from your photo. Fit can vary: check the size chart for
                  measurements.
                </p>
                <div className="mt-auto space-y-3 pt-8">
                  {onAddToCart ? (
                    <button type="button" onClick={onAddToCart} className={primary}>
                      {addLabel ?? "Add to cart"}
                    </button>
                  ) : (
                    <p className="font-mono text-[10px] uppercase tracking-[0.24em] text-white/45">
                      This size is sold out. Choose another size on the page.
                    </p>
                  )}
                  <button type="button" onClick={tryAnother} className={secondary}>
                    <RotateCcw size={13} /> Try another
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="flex items-center gap-4">
                  <img
                    src={productImage}
                    alt=""
                    className="h-20 w-16 shrink-0 border border-white/10 object-cover"
                  />
                  <h2 className="font-display text-2xl uppercase leading-[1.05] tracking-[-0.01em]">
                    See it on you
                  </h2>
                </div>
                <ul className="mt-5 space-y-1.5 font-mono text-[10px] uppercase tracking-[0.2em] text-white/45">
                  <li>Stand facing the camera, arms by your sides</li>
                  <li>Waist-up or full body, in good light</li>
                  <li>Just you in the photo</li>
                </ul>

                {preview && step !== "loading" ? (
                  <button
                    type="button"
                    onClick={tryAnother}
                    className="mt-5 self-start font-mono text-[10px] uppercase tracking-[0.28em] text-white/55 underline underline-offset-4 transition-colors hover:text-white"
                  >
                    Choose a different photo
                  </button>
                ) : null}

                <label className="mt-6 flex cursor-pointer items-start gap-3">
                  <input
                    type="checkbox"
                    checked={consent}
                    disabled={step === "loading"}
                    onChange={(e) => setConsent(e.target.checked)}
                    className="mt-1 h-4 w-4 shrink-0 accent-white"
                  />
                  <span className="font-editorial text-[14px] leading-relaxed text-white/65">
                    I agree to my photo being sent to Photoroom, our try-on provider, only to create
                    this image. BXLACK doesn't store it.{" "}
                    <a
                      href="/privacy"
                      target="_blank"
                      rel="noreferrer"
                      className="underline underline-offset-2 hover:text-white"
                    >
                      Privacy policy
                    </a>
                  </span>
                </label>

                {error ? (
                  <p role="alert" className="mt-4 font-editorial text-[14px] text-red-300/90">
                    {error}
                  </p>
                ) : null}

                <div className="mt-auto pt-8">
                  <button
                    type="button"
                    onClick={generate}
                    disabled={!file || !consent || step === "loading"}
                    className={primary}
                  >
                    {step === "loading" ? (
                      <>
                        <Loader2 size={14} className="animate-spin" /> Creating…
                      </>
                    ) : step === "error" ? (
                      "Try again"
                    ) : (
                      "Try it on"
                    )}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
