import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import type { Json } from "@/integrations/supabase/types";
import { publicStorageUrls, type CatalogProductWithUrls } from "@/lib/catalog";

/**
 * Virtual try-on: on a product page the shopper turns on their camera and
 * sees the piece laid over their body, tracked live in the browser (nothing
 * is uploaded). Which products offer it, and each one's garment image and
 * fit, are set in Studio → Store → Try-on and stored in store_settings
 * under "tryon".
 */

/** Where the garment sits: tops follow the shoulders, bottoms the hips. */
export type TryOnKind = "top" | "bottom";

export type TryOnItem = {
  /**
   * product-images storage path of the garment cut-out (front view, background
   * removed). Empty: use the product's own photo.
   */
  image: string;
  kind: TryOnKind;
  /** Size multiplier, 1 = default fit. */
  scale: number;
  /** Nudge up (negative) or down (positive), as a share of shoulder/hip width. */
  offset: number;
};

export type TryOnSettings = {
  enabled: boolean;
  /** Products that offer try-on, by product id. */
  items: Record<string, TryOnItem>;
};

export const SCALE_MIN = 0.6;
export const SCALE_MAX = 1.6;
export const OFFSET_MIN = -0.6;
export const OFFSET_MAX = 0.6;

export const DEFAULT_TRYON_SETTINGS: TryOnSettings = { enabled: true, items: {} };

const SETTINGS_KEY = "tryon";

const clamp = (v: unknown, min: number, max: number, fallback: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;

/** A sensible starting type from the product's category name. */
export function guessKind(category: string): TryOnKind {
  return /jean|denim|pant|trouser|short|jogger|cargo|bottom|skirt/i.test(category)
    ? "bottom"
    : "top";
}

export function newTryOnItem(category: string): TryOnItem {
  return { image: "", kind: guessKind(category), scale: 1, offset: 0 };
}

function resolveSettings(saved: unknown): TryOnSettings {
  if (!saved || typeof saved !== "object") return DEFAULT_TRYON_SETTINGS;
  const s = saved as { enabled?: unknown; items?: unknown };
  const items: Record<string, TryOnItem> = {};
  if (s.items && typeof s.items === "object" && !Array.isArray(s.items)) {
    for (const [id, raw] of Object.entries(s.items as Record<string, unknown>)) {
      if (!raw || typeof raw !== "object") continue;
      const r = raw as Record<string, unknown>;
      items[id] = {
        image: typeof r.image === "string" ? r.image : "",
        kind: r.kind === "bottom" ? "bottom" : "top",
        scale: clamp(r.scale, SCALE_MIN, SCALE_MAX, 1),
        offset: clamp(r.offset, OFFSET_MIN, OFFSET_MAX, 0),
      };
    }
  }
  return { enabled: typeof s.enabled === "boolean" ? s.enabled : true, items };
}

/** Thrown to the admin when the store_settings migration hasn't been run yet. */
export class TryOnTableMissing extends Error {}

function isMissingTable(error: { code?: string; message?: string }) {
  const message = error.message ?? "";
  return (
    error.code === "42P01" ||
    error.code === "PGRST205" ||
    (/store_settings/.test(message) && /not find|does not exist/.test(message))
  );
}

export async function fetchTryOnSettingsStrict(): Promise<TryOnSettings> {
  const { data, error } = await supabase
    .from("store_settings")
    .select("value")
    .eq("key", SETTINGS_KEY)
    .maybeSingle();
  if (error) {
    if (isMissingTable(error)) throw new TryOnTableMissing(error.message);
    throw error;
  }
  return resolveSettings(data?.value);
}

export async function saveTryOnSettings(settings: TryOnSettings) {
  const { error } = await supabase
    .from("store_settings")
    .upsert({ key: SETTINGS_KEY, value: settings as unknown as Json });
  if (error) {
    if (isMissingTable(error)) throw new TryOnTableMissing(error.message);
    throw error;
  }
}

export function useTryOnSettingsAdmin() {
  return useQuery({
    queryKey: ["tryon-settings", "admin"],
    queryFn: fetchTryOnSettingsStrict,
    retry: (count, e) => !(e instanceof TryOnTableMissing) && count < 2,
  });
}

/** What the product page needs to open try-on for one product: ready-to-draw image URL and fit. */
export type TryOnGarment = Omit<TryOnItem, "image"> & {
  imageUrl: string;
  /** The product's back photo, shown when the shopper turns away. Empty when there isn't one. */
  backImageUrl: string;
};

export function garmentFor(item: TryOnItem, product: CatalogProductWithUrls): TryOnGarment | null {
  const imageUrl = item.image
    ? (publicStorageUrls([item.image])[item.image] ?? "")
    : (product.imageUrl ?? product.cardImageUrl ?? "");
  if (!imageUrl) return null;
  // An uploaded cut-out is a front view only; the product's back photo pairs with its front photo.
  const backImageUrl = item.image ? "" : (product.backImageUrl ?? "");
  return { kind: item.kind, scale: item.scale, offset: item.offset, imageUrl, backImageUrl };
}

/** For the product page: this product's try-on garment, or null when it doesn't offer try-on. */
export function useTryOnGarment(product: CatalogProductWithUrls | undefined): TryOnGarment | null {
  const { data } = useQuery({
    queryKey: ["tryon-settings"],
    queryFn: () => fetchTryOnSettingsStrict().catch(() => DEFAULT_TRYON_SETTINGS),
    staleTime: 5 * 60_000,
  });
  if (!product || !data?.enabled) return null;
  const item = data.items[product.id];
  return item ? garmentFor(item, product) : null;
}

/**
 * Whether an image has see-through pixels. A garment photo on a solid
 * background would show as a box over the shopper, so the Studio warns.
 * Resolves null when the image can't be read.
 */
export function hasTransparency(url: string): Promise<boolean | null> {
  return new Promise((resolve) => {
    if (!url || typeof window === "undefined") return resolve(null);
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onerror = () => resolve(null);
    img.onload = () => {
      try {
        const size = 96;
        const c = document.createElement("canvas");
        c.width = size;
        c.height = size;
        const ctx = c.getContext("2d", { willReadFrequently: true });
        if (!ctx) return resolve(null);
        ctx.drawImage(img, 0, 0, size, size);
        const { data } = ctx.getImageData(0, 0, size, size);
        let clear = 0;
        for (let i = 3; i < data.length; i += 4) if (data[i] < 200) clear++;
        resolve(clear > size * size * 0.04);
      } catch {
        resolve(null);
      }
    };
    img.src = url;
  });
}
