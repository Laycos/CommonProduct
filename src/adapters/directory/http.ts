/**
 * External directory providers over HTTP. Results are suggestions with
 * provenance and licence; never price/cost/tax/stock. Requests carry no user
 * or tenant data — only the GTIN.
 */
import type { DirectorySuggestion } from "../../contracts/barcode.js";
import { displayGtin } from "../../domain/gtin.js";
import type { ClassifiedCode } from "../../domain/scan.js";
import type { ProductDirectoryProvider } from "../../ports/index.js";

export type FetchLike = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface HttpDirectoryOptions {
  name: string;
  url: (gtin: string) => string;
  map: (json: unknown, gtin14: string) => Omit<DirectorySuggestion, "provider" | "providerKind" | "fetchedAt" | "authoritative"> | null;
  fetch?: FetchLike;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

export function createHttpDirectoryProvider(o: HttpDirectoryOptions): ProductDirectoryProvider {
  return {
    name: o.name,
    kind: "EXTERNAL",
    timeoutMs: o.timeoutMs ?? 2500,
    supports: (code: ClassifiedCode) => !!code.gtin14 && !code.restrictedCirculation,
    async lookup(code, ctx) {
      const f = o.fetch ?? (globalThis.fetch as unknown as FetchLike | undefined);
      if (!f) throw new Error("fetch unavailable");
      const res = await f(o.url(displayGtin(code.gtin14!)), { signal: ctx.signal, headers: { Accept: "application/json", "User-Agent": "N4A-CommonProducts/0.1", ...(o.headers ?? {}) } });
      if (res.status === 404) return [];
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const mapped = o.map(await res.json(), code.gtin14!);
      if (!mapped) return [];
      return [{ ...mapped, provider: o.name, providerKind: "EXTERNAL", fetchedAt: new Date().toISOString(), authoritative: false }];
    },
  };
}

/**
 * Open Food Facts (food/cosmetics categories mostly). Database licence ODbL,
 * images CC BY-SA — attribution required. Coverage is partial: it is not a
 * universal catalogue.
 */
export function openFoodFactsProvider(options: { fetch?: FetchLike; baseUrl?: string; timeoutMs?: number } = {}): ProductDirectoryProvider {
  const base = options.baseUrl ?? "https://world.openfoodfacts.org";
  return createHttpDirectoryProvider({
    name: "openfoodfacts",
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    url: (gtin) => `${base}/api/v2/product/${encodeURIComponent(gtin)}.json?fields=code,product_name,brands,categories_tags,image_front_url,quantity`,
    map: (json, gtin14) => {
      const j = json as { status?: number; product?: { code?: string; product_name?: string; brands?: string; categories_tags?: string[]; image_front_url?: string; quantity?: string } };
      if (j.status !== 1 || !j.product) return null;
      const p = j.product;
      return {
        reference: p.code ?? gtin14,
        gtin14,
        ...(p.product_name ? { name: p.product_name.slice(0, 200) } : {}),
        ...(p.brands ? { brand: p.brands.split(",")[0]!.trim().slice(0, 120) } : {}),
        ...(p.categories_tags?.length ? { categoryPath: p.categories_tags.slice(0, 5) } : {}),
        ...(p.image_front_url && /^https:\/\//.test(p.image_front_url) ? { imageUrls: [p.image_front_url] } : {}),
        ...(p.quantity ? { attributes: { quantity: p.quantity.slice(0, 64) } } : {}),
        confidence: p.product_name ? 0.7 : 0.3,
        license: "ODbL-1.0 (data), CC-BY-SA-3.0 (images)",
        attribution: "Open Food Facts contributors — openfoodfacts.org",
      };
    },
  });
}
