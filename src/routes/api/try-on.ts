import { createFileRoute } from "@tanstack/react-router";
import { supabase } from "@/integrations/supabase/client";
import { publicStorageUrls } from "@/lib/catalog";

/**
 * POST /api/try-on — multipart form:
 *   photo    the shopper's photo (JPG or PNG, up to 10 MB)
 *   product  the product's slug
 *   consent  "yes"
 * Answers with the generated image (image/jpeg), or JSON { error }.
 *
 * The product image is looked up here, never taken from the request, so the
 * endpoint can't be used to dress arbitrary images. The shopper's photo only
 * lives in memory for the length of the request.
 */

const MAX_BYTES = 10 * 1024 * 1024;

// Each try-on costs money: a few per visitor per 10 minutes. In-memory, so
// per server instance; enough to stop casual abuse.
const WINDOW_MS = 10 * 60 * 1000;
const PER_WINDOW = 5;
const hits = new Map<string, number[]>();
function allow(ip: string): boolean {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= PER_WINDOW) {
    hits.set(ip, recent);
    return false;
  }
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return true;
}

/** JPG or PNG by content, not just by the name or type the browser claims. */
async function imageKind(file: Blob): Promise<"jpeg" | "png" | null> {
  const b = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  return null;
}

const fail = (status: number, error: string) =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

export const Route = createFileRoute("/api/try-on")({
  server: {
    handlers: {
      GET: () => fail(405, "Use POST."),
      POST: async ({ request }) => {
        // Only from our own pages.
        const origin = request.headers.get("origin");
        if (origin && new URL(origin).host !== new URL(request.url).host)
          return fail(403, "Not allowed.");

        let form: FormData;
        try {
          form = await request.formData();
        } catch {
          return fail(400, "Please choose a photo.");
        }
        if (form.get("consent") !== "yes")
          return fail(400, "Please confirm you agree to your photo being processed.");
        const photo = form.get("photo");
        if (!(photo instanceof Blob) || photo.size === 0)
          return fail(400, "Please choose a photo.");
        if (photo.size > MAX_BYTES) return fail(413, "That photo is over 10 MB.");
        const kind = await imageKind(photo);
        if (!kind) return fail(415, "Please use a JPG or PNG photo.");

        const slug = String(form.get("product") ?? "");
        const { data: product } = await supabase
          .from("products")
          .select("image_path")
          .eq("slug", slug)
          .eq("published", true)
          .maybeSingle();
        const garmentUrl = product?.image_path
          ? publicStorageUrls([product.image_path])[product.image_path]
          : undefined;
        if (!garmentUrl) return fail(404, "This piece can't be tried on.");

        // Counted only for requests that reach Photoroom (the ones that cost).
        const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
        if (!allow(ip))
          return fail(429, "You've tried on a lot in a short time. Please wait a few minutes.");

        const { photoroomTryOn, TryOnUnavailable } = await import("@/lib/photoroom.server");
        try {
          const person = new Blob([await photo.arrayBuffer()], { type: `image/${kind}` });
          const result = await photoroomTryOn({ garmentUrl, person });
          return new Response(result.body, {
            headers: { "content-type": result.contentType, "cache-control": "no-store" },
          });
        } catch (e) {
          if (e instanceof TryOnUnavailable)
            return fail(503, "Try-on is unavailable right now. Please try again later.");
          return fail(502, "We couldn't create your try-on. Please try another photo.");
        }
      },
    },
  },
});
