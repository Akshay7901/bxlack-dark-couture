import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, Camera, ExternalLink, ImagePlus, Loader2 } from "lucide-react";
import { Badge } from "@/components/admin/Badge";
import { fetchProducts, uploadProductImage, type CatalogProductWithUrls } from "@/lib/catalog";
import {
  DEFAULT_TRYON_SETTINGS,
  OFFSET_MAX,
  OFFSET_MIN,
  SCALE_MAX,
  SCALE_MIN,
  TryOnTableMissing,
  garmentFor,
  hasTransparency,
  newTryOnItem,
  saveTryOnSettings,
  useTryOnSettingsAdmin,
  type TryOnGarment,
  type TryOnItem,
  type TryOnSettings,
} from "@/lib/tryon";
import { prepareGarment, type PreparedGarment } from "@/lib/garmentCutout";

const VirtualTryOn = lazy(() =>
  import("@/components/VirtualTryOn").then((m) => ({ default: m.VirtualTryOn })),
);

const labelClass = "font-mono text-[11px] uppercase tracking-[0.28em] text-neutral-400";
const inputClass =
  "mt-2 w-full border border-black/15 bg-transparent px-3 py-2.5 font-mono text-[14px] text-neutral-900 outline-none transition-colors focus:border-black/60";

/** Studio → Store → Try-on: which products offer the camera try-on, and how each one fits. */
export function AdminTryOn() {
  const qc = useQueryClient();
  const { data: saved, isLoading, error } = useTryOnSettingsAdmin();
  const tableMissing = error instanceof TryOnTableMissing;
  const { data: products = [] } = useQuery({
    queryKey: ["admin-products"],
    queryFn: () => fetchProducts(true),
  });

  const [form, setForm] = useState<TryOnSettings>(DEFAULT_TRYON_SETTINGS);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<{ garment: TryOnGarment; name: string } | null>(null);
  const closeTest = useCallback(() => setTesting(null), []);
  useEffect(() => {
    if (saved) setForm(saved);
  }, [saved]);

  const setItem = (id: string, item: TryOnItem | null) =>
    setForm((f) => {
      const items = { ...f.items };
      if (item) items[id] = item;
      else delete items[id];
      return { ...f, items };
    });

  const dirty = !!saved && JSON.stringify(form) !== JSON.stringify(saved);
  const canSave = !tableMissing && dirty && !saving;
  const count = products.filter((p) => form.items[p.id]).length;

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    try {
      // Drop products that have since been deleted.
      const ids = new Set(products.map((p) => p.id));
      const items = Object.fromEntries(Object.entries(form.items).filter(([id]) => ids.has(id)));
      await saveTryOnSettings({ ...form, items });
      toast.success("Try-on saved");
      await qc.invalidateQueries({ queryKey: ["tryon-settings"] });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not save");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="space-y-8 pb-20">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 className="font-display text-xl uppercase tracking-[-0.01em] text-neutral-900">
            Try-on
          </h2>
          <p className="mt-1.5 font-mono text-[11px] uppercase tracking-[0.22em] text-neutral-500">
            “Try it on” camera button on product pages
          </p>
        </div>
        <a
          href="/shop"
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.24em] text-neutral-500 hover:text-black"
        >
          View shop <ExternalLink size={12} />
        </a>
      </div>

      {tableMissing ? (
        <div className="border border-amber-500/30 bg-amber-50 p-5 font-sans text-[13px] leading-relaxed text-amber-900">
          Store settings aren't set up in the database yet. Open the Supabase SQL Editor, run{" "}
          <code className="font-mono">apply-store-settings.sql</code>, then reload this page.
        </div>
      ) : null}

      {isLoading ? (
        <p className="font-mono text-[12px] uppercase tracking-[0.3em] text-neutral-500">
          Loading…
        </p>
      ) : error && !tableMissing ? (
        <p className="font-sans text-[13px] text-red-600">
          {error instanceof Error ? error.message : "Could not load"}
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-4 border border-black/12 p-5">
            <div>
              <p className="flex items-center gap-2 text-[14px] font-semibold text-neutral-900">
                Show “Try it on”
                {form.enabled && count > 0 ? (
                  <Badge tone="success">On for {count}</Badge>
                ) : (
                  <Badge tone="neutral">Hidden</Badge>
                )}
              </p>
              <p className="mt-1 max-w-xl text-[13px] text-neutral-500">
                Shoppers turn on their camera and see the piece follow their body. It runs on their
                device; nothing is recorded or uploaded. Turn off to hide it everywhere without
                losing your setup.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={form.enabled}
              aria-label="Show Try it on"
              disabled={tableMissing}
              onClick={() => setForm((f) => ({ ...f, enabled: !f.enabled }))}
              className={`relative h-6 w-11 shrink-0 rounded-full transition-colors disabled:opacity-40 ${
                form.enabled ? "bg-black" : "bg-neutral-300"
              }`}
            >
              <span
                className={`absolute left-0 top-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform ${
                  form.enabled ? "translate-x-[22px]" : "translate-x-0.5"
                }`}
              />
            </button>
          </div>

          <div className="border border-black/12 bg-neutral-50 p-5 text-[13px] leading-relaxed text-neutral-600">
            <p className="font-semibold text-neutral-900">What image to use</p>
            <p className="mt-1">
              Your product photo works: the model is removed automatically and only the clothes are
              shown on the shopper (when the photo shows a full outfit, only this product is kept).
              For the cleanest result, use a front-facing photo with the arms down at the sides, or
              upload a garment-only cut-out with the background removed. Use
              <span className="font-semibold"> Test with camera</span> to check the fit, then adjust
              size and position.
            </p>
          </div>

          <div>
            <p className="text-[14px] font-semibold text-neutral-900">
              Products ({count} with try-on)
            </p>
            <ul className="mt-4 space-y-3">
              {products.map((p) => (
                <ProductRow
                  key={p.id}
                  product={p}
                  item={form.items[p.id] ?? null}
                  onChange={(item) => setItem(p.id, item)}
                  onTest={(garment) => setTesting({ garment, name: p.name })}
                />
              ))}
            </ul>
          </div>
        </>
      )}

      {!isLoading && !tableMissing ? (
        <div className="sticky bottom-0 -mx-1 flex items-center justify-end gap-4 border-t border-black/10 bg-white/95 px-1 py-3 backdrop-blur">
          {dirty ? <span className="text-[12px] text-neutral-500">Unsaved changes</span> : null}
          {dirty ? (
            <button
              type="button"
              onClick={() => saved && setForm(saved)}
              className="font-mono text-[10px] uppercase tracking-[0.28em] text-neutral-500 hover:text-black"
            >
              Discard
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void save()}
            disabled={!canSave}
            className="flex items-center gap-2 border border-black bg-black px-6 py-3 font-mono text-[10px] uppercase tracking-[0.3em] text-white transition-colors hover:bg-transparent hover:text-black disabled:opacity-40"
          >
            {saving ? <Loader2 size={13} className="animate-spin" /> : null}
            Save changes
          </button>
        </div>
      ) : null}

      {testing ? (
        <Suspense fallback={null}>
          <VirtualTryOn garment={testing.garment} productName={testing.name} onClose={closeTest} />
        </Suspense>
      ) : null}
    </section>
  );
}

function ProductRow({
  product,
  item,
  onChange,
  onTest,
}: {
  product: CatalogProductWithUrls;
  item: TryOnItem | null;
  onChange: (item: TryOnItem | null) => void;
  onTest: (garment: TryOnGarment) => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const garment = item ? garmentFor(item, product) : null;
  const preview = garment?.imageUrl ?? "";

  // Warn when the image has a solid background: it would show as a box on the shopper.
  const [transparent, setTransparent] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    setTransparent(null);
    if (preview) void hasTransparency(preview).then((t) => alive && setTransparent(t));
    return () => {
      alive = false;
    };
  }, [preview]);

  // What shoppers will actually see: the clothes cut out of the photo.
  const kind = item?.kind ?? "top";
  const [prepared, setPrepared] = useState<PreparedGarment | null>(null);
  const [preparing, setPreparing] = useState(false);
  useEffect(() => {
    let alive = true;
    setPrepared(null);
    if (!preview) return;
    setPreparing(true);
    prepareGarment(preview, kind)
      .then((p) => alive && setPrepared(p))
      .catch(() => undefined)
      .finally(() => alive && setPreparing(false));
    return () => {
      alive = false;
    };
  }, [preview, kind]);

  const upload = async (file: File | undefined) => {
    if (!file || !item) return;
    if (!file.type.startsWith("image/")) {
      toast.error("Choose an image file");
      return;
    }
    setUploading(true);
    try {
      onChange({ ...item, image: await uploadProductImage(file) });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Upload failed");
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const thumb = product.cardImageUrl ?? product.imageUrl;

  return (
    <li className={`border p-4 transition-colors ${item ? "border-black/30" : "border-black/12"}`}>
      <div className="flex items-center gap-3">
        <span className="block h-14 w-11 shrink-0 overflow-hidden bg-neutral-100">
          {thumb ? <img src={thumb} alt="" className="h-full w-full object-cover" /> : null}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-semibold text-neutral-900">
            {product.name}
          </span>
          <span className="block text-[11px] text-neutral-500">
            {product.category}
            {product.published ? "" : " · Unpublished"}
          </span>
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={!!item}
          aria-label={`Try-on for ${product.name}`}
          onClick={() => onChange(item ? null : newTryOnItem(product.category))}
          className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${item ? "bg-black" : "bg-neutral-300"}`}
        >
          <span
            className={`absolute left-0 top-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform ${
              item ? "translate-x-[22px]" : "translate-x-0.5"
            }`}
          />
        </button>
      </div>

      {item ? (
        <div className="mt-4 grid gap-5 border-t border-black/10 pt-4 sm:grid-cols-[150px_1fr]">
          <div>
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              disabled={uploading}
              aria-label={item.image ? "Replace try-on image" : "Upload try-on image"}
              className="relative flex aspect-square w-full items-center justify-center overflow-hidden bg-[repeating-conic-gradient(#e9e9e9_0%_25%,#fafafa_0%_50%)] bg-[length:16px_16px] text-neutral-500 hover:text-black"
            >
              {preview ? (
                <img
                  src={prepared?.preview || preview}
                  alt=""
                  className={`h-full w-full object-contain p-2 transition-opacity ${preparing ? "opacity-40" : ""}`}
                />
              ) : (
                <span className="flex flex-col items-center gap-2 font-mono text-[10px] uppercase tracking-[0.2em]">
                  <ImagePlus size={20} /> Upload
                </span>
              )}
              {uploading || preparing ? (
                <span className="absolute inset-0 flex items-center justify-center bg-white/40">
                  <Loader2 size={18} className="animate-spin" />
                </span>
              ) : null}
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/webp"
              className="hidden"
              onChange={(e) => void upload(e.target.files?.[0])}
            />
            <div className="mt-2 flex flex-col gap-1">
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className="font-mono text-[10px] uppercase tracking-[0.2em] text-neutral-500 hover:text-black"
              >
                {item.image ? "Replace image" : "Upload cut-out"}
              </button>
              {item.image ? (
                <button
                  type="button"
                  onClick={() => onChange({ ...item, image: "" })}
                  className="font-mono text-[10px] uppercase tracking-[0.2em] text-neutral-500 hover:text-black"
                >
                  Use product photo
                </button>
              ) : null}
            </div>
          </div>

          <div className="min-w-0 space-y-4">
            <p className="text-[12px] text-neutral-500">
              {item.image
                ? "Using the uploaded cut-out."
                : "Using the product photo, with the model removed (preview on the left)."}
            </p>
            {transparent === false && prepared && !prepared.anchor ? (
              <p className="flex items-start gap-2 border border-amber-500/30 bg-amber-50 p-3 text-[12px] leading-snug text-amber-900">
                <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                This image has a solid background, so it will show as a box over the shopper. Upload
                a version with the background removed.
              </p>
            ) : null}

            <label className="block max-w-xs">
              <span className={labelClass}>Worn on</span>
              <select
                className={`${inputClass} [&>option]:bg-white`}
                value={item.kind}
                onChange={(e) =>
                  onChange({ ...item, kind: e.target.value === "bottom" ? "bottom" : "top" })
                }
              >
                <option value="top">Upper body (T-shirt, shirt, hoodie, jacket)</option>
                <option value="bottom">Lower body (jeans, trousers, shorts)</option>
              </select>
            </label>

            <div className="grid gap-4 sm:grid-cols-2">
              <label className="block">
                <span className={labelClass}>Size · {Math.round(item.scale * 100)}%</span>
                <input
                  type="range"
                  min={SCALE_MIN}
                  max={SCALE_MAX}
                  step={0.05}
                  value={item.scale}
                  onChange={(e) => onChange({ ...item, scale: Number(e.target.value) })}
                  className="mt-3 w-full accent-black"
                />
              </label>
              <label className="block">
                <span className={labelClass}>
                  Position · {item.offset === 0 ? "default" : item.offset < 0 ? "higher" : "lower"}
                </span>
                <input
                  type="range"
                  min={OFFSET_MIN}
                  max={OFFSET_MAX}
                  step={0.02}
                  value={item.offset}
                  onChange={(e) => onChange({ ...item, offset: Number(e.target.value) })}
                  className="mt-3 w-full accent-black"
                />
              </label>
            </div>

            <button
              type="button"
              disabled={!garment}
              onClick={() => garment && onTest(garment)}
              className="flex items-center gap-2 border border-black px-4 py-2.5 font-mono text-[10px] uppercase tracking-[0.24em] text-black transition-colors hover:bg-black hover:text-white disabled:opacity-40"
            >
              <Camera size={13} /> Test with camera
            </button>
            {!garment ? (
              <p className="text-[12px] text-amber-700">
                This product has no photo yet; upload a cut-out.
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
    </li>
  );
}
