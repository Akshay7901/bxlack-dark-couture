import type { NormalizedLandmark } from "@mediapipe/tasks-vision";
import type { TryOnKind } from "@/lib/tryon";

/**
 * Turns a product photo into a try-on garment. Product photos usually show a
 * model wearing the piece; for try-on only the clothes may show. A
 * segmentation model labels every pixel (background, hair, skin, face,
 * clothes, accessories) and only clothing pixels are kept. When the model
 * wears a top and bottoms, the photo is split at the waist so only the piece
 * being sold remains. The model's shoulders (or hips) are found too, so the
 * live view can line those points up with the shopper's: the fit then comes
 * from the photo itself rather than guessed proportions.
 *
 * A photo with no person in it (a flat or invisible-mannequin cut-out) is
 * used as it is.
 */

// Keep in step with the @mediapipe/tasks-vision version in package.json.
const VISION_VERSION = "1.2.3";
export const WASM_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VISION_VERSION}/wasm`;
export const POSE_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";
export const SEGMENT_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/latest/selfie_multiclass_256x256.tflite";

/** selfie_multiclass categories. */
const CLOTHES = 4;
/** Images are processed at most this big (the live view never draws them larger). */
const MAX_SIDE = 1200;

type Vision = typeof import("@mediapipe/tasks-vision");
type Fileset = Awaited<ReturnType<Vision["FilesetResolver"]["forVisionTasks"]>>;

let visionPromise: Promise<{ vision: Vision; fileset: Fileset }> | null = null;
/** The MediaPipe library and its wasm runtime, loaded once per visit. */
export function loadVision() {
  if (!visionPromise) {
    visionPromise = (async () => {
      const vision = await import("@mediapipe/tasks-vision");
      const fileset = await vision.FilesetResolver.forVisionTasks(WASM_URL);
      return { vision, fileset };
    })();
    visionPromise.catch(() => {
      visionPromise = null;
    });
  }
  return visionPromise;
}

type Point = { x: number; y: number };

export type PreparedGarment = {
  /** What to draw: the clothes-only canvas, or the original image. */
  source: HTMLCanvasElement | HTMLImageElement;
  width: number;
  height: number;
  /**
   * The model's shoulders (tops) or hips (bottoms) in `source` pixels,
   * left then right as seen in the photo. Null for a photo without a person.
   */
  anchor: { a: Point; b: Point } | null;
  /**
   * The model's body length the garment covers, in `source` pixels: shoulders
   * to hips for a top, hips to knees for bottoms. Lets the live view size the
   * garment by height too, so it stays right when the shopper turns sideways
   * (shoulders look narrower, the body doesn't get shorter). Null if unknown.
   */
  length: number | null;
  /** A small image of the result, for the intro screen. */
  preview: string;
};

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    // Keeps canvases readable (needed for processing and "Save photo").
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not load the garment image"));
    img.src = url;
  });
}

function previewOf(source: CanvasImageSource, w: number, h: number): string {
  try {
    const k = Math.min(1, 320 / Math.max(w, h));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(w * k));
    c.height = Math.max(1, Math.round(h * k));
    c.getContext("2d")?.drawImage(source, 0, 0, c.width, c.height);
    return c.toDataURL("image/png");
  } catch {
    return "";
  }
}

/**
 * The row where one garment ends over another (a shirt hem over jeans), as
 * the row with the strongest straight horizontal edge across the clothing in
 * [y0, y1). Fabric texture brightens and darkens at random and averages out
 * along a row; a hem is one line, lighter on one side all the way across, so
 * it adds up. Null when there's no clear edge.
 */
function findHem(
  keep: Uint8Array,
  d: Uint8ClampedArray,
  W: number,
  H: number,
  xFrom: number,
  xTo: number,
  yFrom: number,
  yTo: number,
): number | null {
  const x0 = Math.max(0, Math.floor(xFrom));
  const x1 = Math.min(W, Math.ceil(xTo));
  const y0 = Math.max(3, Math.floor(yFrom));
  const y1 = Math.min(H - 3, Math.ceil(yTo));
  const lum = (i: number) => d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11;
  const rows: number[] = [];
  for (let y = y0; y < y1; y++) {
    let sum = 0;
    let n = 0;
    for (let x = x0; x < x1; x += 2) {
      const i = y * W + x;
      if (!keep[i] || !keep[i - 3 * W] || !keep[i + 3 * W]) continue;
      sum += lum(i + 3 * W) - lum(i - 3 * W);
      n++;
    }
    rows.push(n > 10 ? Math.abs(sum / n) : 0);
  }
  let best = 0;
  let line: number | null = null;
  for (let k = 2; k < rows.length - 2; k++) {
    const v = rows[k - 2] + rows[k - 1] + rows[k] + rows[k + 1] + rows[k + 2];
    if (v > best) {
      best = v;
      line = y0 + k;
    }
  }
  // An average step under ~1.5 brightness levels per row is just noise.
  return best > 7.5 ? line : null;
}

const cache = new Map<string, Promise<PreparedGarment>>();

export function prepareGarment(url: string, kind: TryOnKind): Promise<PreparedGarment> {
  const key = `${kind}|${url}`;
  let p = cache.get(key);
  if (!p) {
    p = build(url, kind);
    cache.set(key, p);
    p.catch(() => cache.delete(key));
  }
  return p;
}

async function build(url: string, kind: TryOnKind): Promise<PreparedGarment> {
  const img = await loadImage(url);
  const plain = (): PreparedGarment => ({
    source: img,
    width: img.naturalWidth,
    height: img.naturalHeight,
    anchor: null,
    length: null,
    preview: url,
  });

  // Work on a copy no bigger than MAX_SIDE.
  const k = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  const W = Math.max(1, Math.round(img.naturalWidth * k));
  const H = Math.max(1, Math.round(img.naturalHeight * k));
  const work = document.createElement("canvas");
  work.width = W;
  work.height = H;
  const wctx = work.getContext("2d", { willReadFrequently: true });
  if (!wctx) return plain();
  wctx.drawImage(img, 0, 0, W, H);

  let pose: NormalizedLandmark[] | null = null;
  let mask: Uint8Array | null = null;
  let mw = 0;
  let mh = 0;
  try {
    const { vision, fileset } = await loadVision();
    const poser = await vision.PoseLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: POSE_MODEL_URL, delegate: "CPU" },
      runningMode: "IMAGE",
      numPoses: 1,
    });
    // Often null for cropped shots (no head), so segmentation still runs below.
    pose = poser.detect(work).landmarks[0] ?? null;
    poser.close();

    const segmenter = await vision.ImageSegmenter.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: SEGMENT_MODEL_URL, delegate: "CPU" },
      runningMode: "IMAGE",
      outputCategoryMask: true,
      outputConfidenceMasks: false,
    });
    const result = segmenter.segment(work);
    const m = result.categoryMask;
    if (m) {
      mask = m.getAsUint8Array().slice();
      mw = m.width;
      mh = m.height;
    }
    result.close?.();
    segmenter.close();
  } catch {
    return plain();
  }
  if (!mask || !mw || !mh) return plain();

  // No model in the photo (no skin, hair or face): a garment-only cut-out, use as is.
  let personPixels = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i] >= 1 && mask[i] <= 3) personPixels++;
  if (personPixels < mask.length * 0.005) return plain();

  const px = (i: number): Point | null => {
    const l = pose?.[i];
    return l && (l.visibility ?? 1) > 0.4 ? { x: l.x * W, y: l.y * H } : null;
  };
  const ls = px(11);
  const rs = px(12);
  const lh = px(23);
  const rh = px(24);
  const lk = px(25);
  const rk = px(26);

  const pixels = wctx.getImageData(0, 0, W, H);
  const d = pixels.data;
  const isClothes = (x: number, y: number) =>
    mask![
      Math.min(mh - 1, Math.floor((y * mh) / H)) * mw + Math.min(mw - 1, Math.floor((x * mw) / W))
    ] === CLOTHES;

  // keep[i] = 1 for pixels of the piece being sold.
  const keep = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (isClothes(x, y)) keep[y * W + x] = 1;

  // Split top from bottoms at the waist when both shoulders and hips are known.
  if (ls && rs && lh && rh) {
    const shoulderY = (ls.y + rs.y) / 2;
    const hipY = (lh.y + rh.y) / 2;
    const torso = hipY - shoulderY;
    if (torso > H * 0.05) {
      const kneeY = lk && rk ? (lk.y + rk.y) / 2 : hipY + torso;
      const xMin = Math.min(ls.x, rs.x);
      const xMax = Math.max(ls.x, rs.x);
      const hipMin = Math.min(lh.x, rh.x);
      const hipMax = Math.max(lh.x, rh.x);
      const meanColor = (x0: number, x1: number, y0: number, y1: number) => {
        let r = 0,
          g = 0,
          b = 0,
          n = 0;
        for (let y = Math.max(0, Math.floor(y0)); y < Math.min(H, y1); y += 2)
          for (let x = Math.max(0, Math.floor(x0)); x < Math.min(W, x1); x += 2) {
            const i = y * W + x;
            if (!keep[i]) continue;
            r += d[i * 4];
            g += d[i * 4 + 1];
            b += d[i * 4 + 2];
            n++;
          }
        return n > 40 ? [r / n, g / n, b / n] : null;
      };
      const inset = (xMax - xMin) * 0.2;
      const chest = meanColor(
        xMin + inset,
        xMax - inset,
        shoulderY + torso * 0.25,
        hipY - torso * 0.2,
      );
      const hipPad = (hipMax - hipMin) * 0.4;
      const thigh = meanColor(hipMin - hipPad, hipMax + hipPad, hipY + (kneeY - hipY) * 0.5, kneeY);
      const dist = (c: number[], r: number, g: number, b: number) =>
        (c[0] - r) ** 2 + (c[1] - g) ** 2 + (c[2] - b) ** 2;

      // Between these lines a pixel could be either piece; outside them it's clear.
      const bandTop = hipY - torso * 0.15;
      const bandBottom = hipY + torso * 0.5;
      const distinct = chest && thigh && dist(chest, thigh[0], thigh[1], thigh[2]) > 35 * 35;
      // Same-colour pieces (black on black): cut at the hem instead.
      const fallbackLine =
        findHem(
          keep,
          d,
          W,
          H,
          Math.min(xMin, hipMin - hipPad),
          Math.max(xMax, hipMax + hipPad),
          bandTop,
          bandBottom,
        ) ?? hipY + torso * 0.15;
      const BLOCK = 8;
      for (let by = Math.max(0, Math.floor(bandTop)); by < Math.min(H, bandBottom); by += BLOCK)
        for (let bx = 0; bx < W; bx += BLOCK) {
          // Decide per small block (patterned fabric would speckle per pixel).
          let isTop: boolean;
          if (distinct) {
            let r = 0,
              g = 0,
              b = 0,
              n = 0;
            for (let y = by; y < Math.min(H, by + BLOCK); y++)
              for (let x = bx; x < Math.min(W, bx + BLOCK); x++) {
                const i = y * W + x;
                if (!keep[i]) continue;
                r += d[i * 4];
                g += d[i * 4 + 1];
                b += d[i * 4 + 2];
                n++;
              }
            if (!n) continue;
            r /= n;
            g /= n;
            b /= n;
            isTop = dist(chest!, r, g, b) <= dist(thigh!, r, g, b);
          } else {
            // Cut along the hem row exactly rather than in blocks.
            for (let y = by; y < Math.min(H, by + BLOCK); y++) {
              const above = y < fallbackLine;
              if (kind === "top" ? !above : above)
                keep.fill(0, y * W + bx, y * W + Math.min(W, bx + BLOCK));
            }
            continue;
          }
          const drop = kind === "top" ? !isTop : isTop;
          if (!drop) continue;
          for (let y = by; y < Math.min(H, by + BLOCK); y++)
            for (let x = bx; x < Math.min(W, bx + BLOCK); x++) keep[y * W + x] = 0;
        }
      // Everything clearly on the other side of the waist goes too.
      for (let y = 0; y < H; y++) {
        const drop = kind === "top" ? y >= bandBottom : y < bandTop;
        if (drop) keep.fill(0, y * W, y * W + W);
      }
    }
  } else if (kind === "bottom") {
    // Cropped shot without a full pose (e.g. waist down): a shirt worn over
    // the jeans shows at the top of the clothing, so cut at the hem found in
    // the upper part of it.
    let top = -1;
    let bottom = -1;
    let left = W;
    let right = -1;
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++)
        if (keep[y * W + x]) {
          if (top < 0) top = y;
          bottom = y;
          if (x < left) left = x;
          if (x > right) right = x;
        }
    if (top >= 0 && bottom - top > H * 0.2) {
      const hem = findHem(keep, d, W, H, left, right, top + 4, top + (bottom - top) * 0.4);
      if (hem !== null) for (let y = 0; y < hem; y++) keep.fill(0, y * W, y * W + W);
    }
  }

  // Apply the mask with a slightly softened edge.
  const maskCanvas = document.createElement("canvas");
  maskCanvas.width = W;
  maskCanvas.height = H;
  const mctx = maskCanvas.getContext("2d");
  if (!mctx) return plain();
  const mdata = mctx.createImageData(W, H);
  let kept = 0;
  for (let i = 0; i < keep.length; i++) {
    if (!keep[i]) continue;
    kept++;
    mdata.data[i * 4 + 3] = Math.min(255, d[i * 4 + 3]);
  }
  // Nothing recognised as clothing: better to show the photo than nothing.
  if (kept < W * H * 0.01) return plain();
  mctx.putImageData(mdata, 0, 0);

  const out = document.createElement("canvas");
  out.width = W;
  out.height = H;
  const octx = out.getContext("2d");
  if (!octx) return plain();
  octx.drawImage(work, 0, 0);
  octx.globalCompositeOperation = "destination-in";
  octx.filter = `blur(${Math.max(0.6, W / 900)}px)`;
  octx.drawImage(maskCanvas, 0, 0);
  octx.filter = "none";
  octx.globalCompositeOperation = "source-over";

  // Crop to the clothes so the preview isn't mostly empty; anchors move with it.
  let x0 = W,
    y0 = H,
    x1 = -1,
    y1 = -1;
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++)
      if (keep[y * W + x]) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
  const pad = 4;
  x0 = Math.max(0, x0 - pad);
  y0 = Math.max(0, y0 - pad);
  x1 = Math.min(W - 1, x1 + pad);
  y1 = Math.min(H - 1, y1 + pad);
  const cw = x1 - x0 + 1;
  const ch = y1 - y0 + 1;
  const cropped = document.createElement("canvas");
  cropped.width = cw;
  cropped.height = ch;
  cropped.getContext("2d")?.drawImage(out, x0, y0, cw, ch, 0, 0, cw, ch);

  const pair = kind === "top" ? [ls, rs] : [lh, rh];
  let anchor: PreparedGarment["anchor"] = null;
  if (pair[0] && pair[1]) {
    const [p, q] = pair[0].x <= pair[1].x ? [pair[0], pair[1]] : [pair[1], pair[0]];
    anchor = { a: { x: p.x - x0, y: p.y - y0 }, b: { x: q.x - x0, y: q.y - y0 } };
  }
  const mid = (p: Point | null, q: Point | null) =>
    p && q ? { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 } : null;
  const from = kind === "top" ? mid(ls, rs) : mid(lh, rh);
  const to = kind === "top" ? mid(lh, rh) : mid(lk, rk);
  const length = from && to ? Math.hypot(to.x - from.x, to.y - from.y) : null;
  return {
    source: cropped,
    width: cw,
    height: ch,
    anchor,
    length: anchor && length && length > 4 ? length : null,
    preview: previewOf(cropped, cw, ch),
  };
}
