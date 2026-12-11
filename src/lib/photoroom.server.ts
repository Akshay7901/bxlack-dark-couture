/**
 * Photoroom Virtual Try-On (https://docs.photoroom.com/image-editing-api-plus-plan/virtual-try-on).
 * Server only: reads PHOTOROOM_API_KEY, which must never reach the browser.
 * A key starting with `sandbox_` is free for testing and returns watermarked images.
 *
 * Nothing is written to disk or kept: the shopper's photo is streamed to
 * Photoroom in memory and the result is handed straight back to the caller.
 * (Photoroom states it doesn't save images processed through its API.)
 */

const ENDPOINT = "https://image-api.photoroom.com/v2/edit";

export class TryOnUnavailable extends Error {}

export async function photoroomTryOn(opts: {
  /** Public URL of the product photo (the garment). */
  garmentUrl: string;
  /** The shopper's photo. */
  person: Blob;
}): Promise<{ body: ArrayBuffer; contentType: string }> {
  const key = process.env.PHOTOROOM_API_KEY;
  if (!key) throw new TryOnUnavailable("PHOTOROOM_API_KEY is not set");

  const form = new FormData();
  // The main image is the garment; the person goes in as the custom model.
  form.append("imageUrl", opts.garmentUrl);
  form.append("virtualModel.model.custom.imageFile", opts.person, "person.jpg");
  form.append("virtualModel.mode", "ai.auto");
  form.append("removeBackground", "false");
  form.append("referenceBox", "originalImage");
  form.append("virtualModel.scene.preset.name", "studio");
  form.append("virtualModel.pose", "standing");
  form.append("export.format", "jpeg");

  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "x-api-key": key },
    body: form,
    signal: AbortSignal.timeout(110_000),
  });
  if (!res.ok) {
    // Errors are JSON; log only the status and code, never the images or key.
    const detail = await res.text().catch(() => "");
    console.error(`Photoroom try-on failed: ${res.status} ${detail.slice(0, 300)}`);
    if (res.status === 402 || res.status === 401 || res.status === 403)
      throw new TryOnUnavailable(`Photoroom ${res.status}`);
    throw new Error(`Photoroom ${res.status}`);
  }
  return {
    body: await res.arrayBuffer(),
    contentType: res.headers.get("content-type") ?? "image/jpeg",
  };
}
