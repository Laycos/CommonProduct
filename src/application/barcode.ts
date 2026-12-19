import type { CommandOptions } from "../contracts/common.js";
import {
  BarcodeAddSchema,
  ResolveRequestSchema,
  type BarcodeAddInput,
  type BarcodeRecord,
  type BarcodeRole,
  type DirectorySuggestion,
  type ResolvedMatch,
  type ResolveRequest,
  type ResolveResult,
} from "../contracts/barcode.js";
import { ProductError } from "../contracts/errors.js";
import type { Product, Variant, VariantInput } from "../contracts/product.js";
import { parseQty } from "../domain/decimal.js";
import { isSellable } from "../domain/lifecycle.js";
import { classifyCode, InvalidScanError, type ClassifiedCode, type Symbology } from "../domain/scan.js";
import { encodeCode128, encodeEan13, encodeEan8, encodeUpcA, type EncodedSymbol } from "../domain/symbology.js";
import { displayGtin } from "../domain/gtin.js";
import type { Kernel } from "../infrastructure/kernel.js";
import { COLLECTIONS, type DataSpaceStore } from "../infrastructure/store.js";
import { claimUnique, lookupUnique, releaseUnique, skuKey } from "../infrastructure/unique.js";
import { parseInput } from "../infrastructure/validate.js";
import type { CatalogService, ProductWithVariants } from "./catalog.js";

const uniqueValue = (canonical: string, role: BarcodeRole, supplierId?: string) => (role === "SUPPLIER" ? `${supplierId ?? "-"}|${canonical}` : canonical);

/** Small scoped TTL cache for directory lookups (per data space + provider + code). */
class TtlCache<V> {
  private readonly m = new Map<string, { v: V; exp: number }>();
  constructor(private readonly ttlMs: number, private readonly max = 500) {}
  get(k: string, now: number): V | undefined {
    const e = this.m.get(k);
    if (!e) return undefined;
    if (e.exp < now) {
      this.m.delete(k);
      return undefined;
    }
    return e.v;
  }
  set(k: string, v: V, now: number): void {
    if (this.m.size >= this.max) this.m.delete(this.m.keys().next().value as string);
    this.m.set(k, { v, exp: now + this.ttlMs });
  }
}

const directoryCache = new TtlCache<DirectorySuggestion[]>(10 * 60 * 1000);

export class BarcodeService {
  constructor(
    private readonly k: Kernel,
    private readonly catalog: CatalogService,
  ) {}

  classify(raw: string, symbology?: Symbology): ClassifiedCode {
    try {
      return classifyCode(raw, { internalPrefixes: this.k.internalCodePrefixes, ...(symbology ? { symbology } : {}) });
    } catch (e) {
      if (e instanceof InvalidScanError) throw new ProductError("INVALID_BARCODE", { message: e.message, details: { reason: e.reason } });
      throw e;
    }
  }

  async add(input: BarcodeAddInput, opts: CommandOptions = {}): Promise<BarcodeRecord> {
    this.k.authorize("barcode:write");
    return this.addInternal(input, opts);
  }

  async addInternal(input: BarcodeAddInput, opts: CommandOptions = {}, txIn?: import("../infrastructure/store.js").UnitOfWork): Promise<BarcodeRecord> {
    const b = parseInput(BarcodeAddSchema, input, "barcode");
    const code = this.classify(b.code, b.symbology as Symbology | undefined);
    if (code.warnings.includes("GTIN_CHECK_DIGIT_INVALID") && b.role !== "LEGACY") {
      throw new ProductError("INVALID_BARCODE", { message: "GTIN check digit is invalid", details: { code: b.code } });
    }
    if (code.scheme === "URL") throw new ProductError("INVALID_BARCODE", { message: "URL payloads cannot identify a product (only GS1 Digital Link)" });
    if (parseQty(b.packQuantity) <= 0n) throw new ProductError("INVALID_ARGUMENT", { message: "packQuantity must be > 0" });
    const run = async (tx: import("../infrastructure/store.js").UnitOfWork) => {
      const variant = await tx.require<Variant>(COLLECTIONS.variants, b.variantId, "variant");
      const id = this.k.newId("bc");
      await claimUnique(tx, "BARCODE", uniqueValue(code.canonical, b.role, b.supplierId), id, "BARCODE_CONFLICT");
      if (b.primary) {
        const existing = await this.k.store.all<BarcodeRecord>(COLLECTIONS.barcodes, [{ field: "variantId", op: "==", value: b.variantId }], 200);
        for (const e of existing.filter((x) => x.primary && x.status === "ACTIVE")) {
          const cur = await tx.require<BarcodeRecord>(COLLECTIONS.barcodes, e.id);
          tx.update(COLLECTIONS.barcodes, e.id, { ...cur, primary: false });
        }
      }
      const rec: Omit<BarcodeRecord, "version" | "createdAt" | "updatedAt"> = {
        id,
        dataSpaceId: this.k.ctx.dataSpaceId,
        variantId: variant.id,
        productId: variant.productId,
        raw: b.code,
        normalized: code.normalized,
        canonical: code.canonical,
        scheme: code.scheme,
        symbology: b.symbology ?? code.symbology,
        role: b.role,
        primary: b.primary,
        packQuantity: b.packQuantity,
        source: b.source,
        ...(b.supplierId ? { supplierId: b.supplierId } : {}),
        status: "ACTIVE",
        history: [{ at: tx.now, actorId: this.k.actorId, action: "ADDED" }],
      };
      const saved = tx.create(COLLECTIONS.barcodes, id, rec) as BarcodeRecord;
      this.k.emit(tx, { type: "BarcodeAdded", aggregateType: "Barcode", aggregateId: id, aggregateVersion: 1, payload: { variantId: variant.id, canonical: code.canonical, role: b.role } });
      this.k.audit(tx, { action: "barcode.add", target: { type: "Barcode", id }, after: { variantId: variant.id, canonical: code.canonical, role: b.role } });
      return saved;
    };
    if (txIn) return run(txIn);
    return this.k.command("barcode.add", opts.idempotencyKey, input, run);
  }

  /** Retires a code (history kept; the code may later be reassigned). */
  async retire(barcodeId: string, opts: CommandOptions = {}): Promise<BarcodeRecord> {
    this.k.authorize("barcode:write");
    return this.k.command("barcode.retire", opts.idempotencyKey, { barcodeId }, async (tx) => {
      const cur = await tx.require<BarcodeRecord>(COLLECTIONS.barcodes, barcodeId, "barcode");
      if (cur.status === "RETIRED") return cur;
      await releaseUnique(tx, "BARCODE", uniqueValue(cur.canonical, cur.role, cur.supplierId), barcodeId);
      const saved = tx.update(COLLECTIONS.barcodes, barcodeId, {
        ...cur,
        status: "RETIRED" as const,
        primary: false,
        history: [...cur.history, { at: tx.now, actorId: this.k.actorId, action: "RETIRED", ...(opts.reason ? { detail: opts.reason } : {}) }],
      });
      this.k.emit(tx, { type: "BarcodeRetired", aggregateType: "Barcode", aggregateId: barcodeId, aggregateVersion: tx.versionOf(COLLECTIONS.barcodes, barcodeId), payload: { variantId: cur.variantId } });
      return saved;
    });
  }

  async listForVariant(variantId: string): Promise<BarcodeRecord[]> {
    this.k.authorize("catalog:read");
    return this.k.store.all<BarcodeRecord>(COLLECTIONS.barcodes, [{ field: "variantId", op: "==", value: variantId }], 500);
  }

  /**
   * Generates a unique INTERNAL identifier (Code 128 printable). Never
   * fabricates a commercial EAN/GTIN: those come from the brand owner's GS1
   * allocation.
   */
  async generateInternalCode(variantId: string, opts: CommandOptions = {}): Promise<BarcodeRecord> {
    this.k.authorize("barcode:write");
    for (let attempt = 0; attempt < 5; attempt++) {
      const rand = this.k.newId("x").slice(-8);
      const code = `${this.k.internalCodePrefix}${rand}`;
      try {
        return await this.add({ variantId, code, role: "INTERNAL", source: "GENERATED", symbology: "CODE_128" }, { idempotencyKey: opts.idempotencyKey ? `${opts.idempotencyKey}-${attempt}` : undefined });
      } catch (e) {
        if (!(e instanceof ProductError && e.code === "BARCODE_CONFLICT")) throw e;
      }
    }
    throw new ProductError("BARCODE_CONFLICT", { message: "could not allocate a unique internal code" });
  }

  /** Encodes a stored code for label printing (Code 128 for internal/SKU, EAN/UPC only for valid GTINs). */
  symbolFor(record: Pick<BarcodeRecord, "canonical" | "scheme" | "normalized">): EncodedSymbol {
    if (record.scheme === "GTIN") {
      const d = displayGtin(record.canonical);
      if (d.length === 13) return encodeEan13(d);
      if (d.length === 12) return encodeUpcA(d);
      if (d.length === 8) return encodeEan8(d);
    }
    return encodeCode128(record.normalized);
  }

  // ------------------------------------------------------------------ resolution

  private async matchesIn(store: DataSpaceStore, code: ClassifiedCode): Promise<ResolvedMatch[]> {
    const keys = [code.canonical, ...code.alternates];
    const records: BarcodeRecord[] = [];
    for (const key of keys) {
      records.push(...(await store.all<BarcodeRecord>(COLLECTIONS.barcodes, [{ field: "canonical", op: "==", value: key }], 200)).filter((r) => r.status === "ACTIVE"));
    }
    const viaBarcode = records.map((r) => ({ variantId: r.variantId, role: r.role as ResolvedMatch["role"], packQuantity: r.packQuantity, barcodeId: r.id, matchedBy: "BARCODE" as const }));
    const extra: Array<{ variantId: string; role: ResolvedMatch["role"]; packQuantity: string; matchedBy: ResolvedMatch["matchedBy"] }> = [];
    // SKU equality (internal labels print the SKU)
    const skuOwner = await lookupUnique(store, "SKU", skuKey(code.normalized));
    if (skuOwner && !viaBarcode.some((m) => m.variantId === skuOwner)) extra.push({ variantId: skuOwner, role: "SKU", packQuantity: "1", matchedBy: "SKU" });
    // supplier alias codes
    const aliasHits = await store.all<Variant>(COLLECTIONS.variants, [{ field: "aliasCodes", op: "array-contains", value: code.normalized.toUpperCase() }], 50);
    for (const v of aliasHits) if (!viaBarcode.some((m) => m.variantId === v.id) && !extra.some((m) => m.variantId === v.id)) extra.push({ variantId: v.id, role: "SUPPLIER", packQuantity: "1", matchedBy: "SUPPLIER_ALIAS" });
    const all = [...viaBarcode, ...extra];
    if (!all.length) return [];
    const variants = await store.getMany<Variant>(COLLECTIONS.variants, all.map((m) => m.variantId));
    const products = await store.getMany<Product>(COLLECTIONS.products, [...variants.values()].map((v) => v.productId));
    const out: ResolvedMatch[] = [];
    const seen = new Set<string>();
    for (const m of all) {
      const v = variants.get(m.variantId);
      const p = v ? products.get(v.productId) : undefined;
      if (!v || !p) continue;
      const key = `${v.id}|${m.packQuantity}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        variantId: v.id,
        productId: p.id,
        sku: v.sku,
        name: v.name ? `${p.name} — ${v.name}` : p.name,
        productState: p.state,
        productType: p.type,
        role: m.role,
        packQuantity: m.packQuantity,
        ...("barcodeId" in m && m.barcodeId ? { barcodeId: m.barcodeId as string } : {}),
        matchedBy: m.matchedBy,
        dataSpaceId: store.dataSpaceId,
        sellable: isSellable(p.state) && v.active,
      });
    }
    return out;
  }

  /**
   * Scan → product. Order: own catalogue (barcode index, SKU, supplier
   * aliases) → explicitly granted shared data spaces → common directory and
   * external providers (suggestions only, never authoritative, never priced).
   * Unknown codes are never auto-created nor auto-sold.
   */
  async resolve(request: ResolveRequest | string): Promise<ResolveResult> {
    this.k.authorize("catalog:read");
    const req = parseInput(ResolveRequestSchema, typeof request === "string" ? { code: request } : request, "resolve request");
    const searched: ResolveResult["searched"] = [];
    let code: ClassifiedCode;
    try {
      code = classifyCode(req.code, { internalPrefixes: this.k.internalCodePrefixes, ...(req.symbology ? { symbology: req.symbology as Symbology } : {}) });
    } catch (e) {
      if (e instanceof InvalidScanError) return { status: "INVALID", code: null, suggestions: [], allowedActions: ["MANUAL_SEARCH"], searched: [{ source: "normalize", outcome: "ERROR", detail: e.reason }] };
      throw e;
    }
    const gs1 = { ...(code.gs1?.lot ? { lot: code.gs1.lot } : {}), ...(code.gs1?.serial ? { serial: code.gs1.serial } : {}), ...(code.gs1?.expiryDate ? { expiryDate: code.gs1.expiryDate } : {}) };

    let t0 = Date.now();
    let matches = await this.matchesIn(this.k.store, code);
    searched.push({ source: `dataspace:${this.k.ctx.dataSpaceId}`, outcome: matches.length ? "HIT" : "MISS", ms: Date.now() - t0 });

    if (!matches.length) {
      for (const g of this.k.ctx.grants.filter((x) => x.scopes.includes("catalog:read"))) {
        t0 = Date.now();
        try {
          const foreign = this.k.foreignStore(g.dataSpaceId, "catalog:read");
          const found = (await this.matchesIn(foreign, code)).map((m) => ({ ...m, sellable: false }));
          searched.push({ source: `shared:${g.dataSpaceId}`, outcome: found.length ? "HIT" : "MISS", ms: Date.now() - t0 });
          matches.push(...found);
        } catch (e) {
          searched.push({ source: `shared:${g.dataSpaceId}`, outcome: "ERROR", detail: e instanceof ProductError ? e.code : "ERROR" });
        }
      }
    }

    if (matches.length > 1 && req.preferRole) {
      const preferred = matches.filter((m) => m.role === req.preferRole);
      if (preferred.length === 1) matches = preferred;
    }
    if (matches.length > 1) {
      // prefer own data space over shared ones
      const own = matches.filter((m) => m.dataSpaceId === this.k.ctx.dataSpaceId);
      if (own.length === 1) matches = own;
    }
    if (matches.length === 1) {
      return { status: "RESOLVED", code, match: matches[0]!, suggestions: [], allowedActions: [], searched, ...gs1 };
    }
    if (matches.length > 1) {
      return { status: "AMBIGUOUS", code, candidates: matches, suggestions: [], allowedActions: ["CHOOSE_CANDIDATE"], searched, ...gs1 };
    }

    const suggestions: DirectorySuggestion[] = [];
    if (req.searchDirectories) {
      for (const provider of this.k.directories) {
        const source = `${provider.kind.toLowerCase()}:${provider.name}`;
        if (!provider.supports(code)) {
          searched.push({ source, outcome: "SKIPPED", detail: "unsupported code" });
          continue;
        }
        if (provider.kind === "EXTERNAL") {
          if (!req.allowExternal || !this.k.can("directory:read_external")) {
            searched.push({ source, outcome: "SKIPPED", detail: "not permitted" });
            continue;
          }
          if (code.restrictedCirculation) {
            searched.push({ source, outcome: "SKIPPED", detail: "restricted circulation number" });
            continue;
          }
        }
        const dsId = (provider as { dataSpaceId?: string }).dataSpaceId;
        if (dsId) {
          try {
            this.k.grantFor(dsId, "directory:read");
          } catch {
            searched.push({ source, outcome: "SKIPPED", detail: "no directory grant" });
            continue;
          }
        }
        const cacheKey = `${this.k.ctx.appId}|${this.k.ctx.dataSpaceId}|${provider.name}|${code.canonical}`;
        const now = this.k.clock.now().getTime();
        const cached = directoryCache.get(cacheKey, now);
        if (cached) {
          suggestions.push(...cached);
          searched.push({ source, outcome: cached.length ? "HIT" : "MISS", detail: "cache" });
          continue;
        }
        const ctrl = new AbortController();
        const timeout = provider.timeoutMs ?? this.k.policies.directoryTimeoutMs;
        let timer: ReturnType<typeof setTimeout> | undefined;
        t0 = Date.now();
        try {
          const res = await Promise.race([
            provider.lookup(code, { signal: ctrl.signal, ...(this.k.ctx.locale ? { locale: this.k.ctx.locale } : {}) }),
            new Promise<never>((_, rej) => {
              timer = setTimeout(() => {
                ctrl.abort();
                rej(new ProductError("PROVIDER_UNAVAILABLE", { message: "timeout" }));
              }, timeout);
            }),
          ]);
          const clean = res.map((s) => ({ ...s, authoritative: false as const }));
          directoryCache.set(cacheKey, clean, now);
          suggestions.push(...clean);
          searched.push({ source, outcome: clean.length ? "HIT" : "MISS", ms: Date.now() - t0 });
        } catch (e) {
          searched.push({ source, outcome: "ERROR", detail: e instanceof Error ? e.message.slice(0, 120) : "error", ms: Date.now() - t0 });
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
    }
    const canCreate = req.purpose === "SALE" ? this.k.can("catalog:write") : this.k.can("catalog:write") || this.k.can("barcode:create_draft");
    return {
      status: "UNKNOWN",
      code,
      suggestions,
      allowedActions: [...(canCreate ? (["CREATE_DRAFT", "LINK_TO_EXISTING"] as const) : []), "MANUAL_SEARCH"],
      searched,
      ...gs1,
    };
  }

  /** Strict variant: throws UNKNOWN_BARCODE / AMBIGUOUS_BARCODE instead of returning a status. */
  async resolveOrThrow(request: ResolveRequest | string): Promise<ResolvedMatch & { lot?: string; serial?: string; expiryDate?: string }> {
    const r = await this.resolve(request);
    if (r.status === "RESOLVED") return { ...r.match!, ...(r.lot ? { lot: r.lot } : {}), ...(r.serial ? { serial: r.serial } : {}), ...(r.expiryDate ? { expiryDate: r.expiryDate } : {}) };
    if (r.status === "AMBIGUOUS") throw new ProductError("AMBIGUOUS_BARCODE", { details: { candidates: r.candidates?.map((c) => ({ variantId: c.variantId, sku: c.sku, role: c.role })) } });
    if (r.status === "INVALID") throw new ProductError("INVALID_BARCODE");
    throw new ProductError("UNKNOWN_BARCODE", { details: { canonical: r.code?.canonical } });
  }

  /**
   * Guided creation of a DRAFT product from an unknown scanned code, optionally
   * prefilled from a directory suggestion chosen by the operator. Never copies
   * price, cost, tax or stock; the operator confirms every field.
   */
  async createDraftFromScan(
    input: { code: string; sku: string; name?: string; suggestion?: DirectorySuggestion; type?: "STOCK_ITEM" | "CONSUMABLE"; variant?: Partial<VariantInput>; categoryId?: string },
    opts: CommandOptions = {},
  ): Promise<ProductWithVariants & { barcode: BarcodeRecord }> {
    if (!this.k.can("catalog:write")) this.k.authorize("barcode:create_draft");
    const code = this.classify(input.code);
    if (code.scheme === "URL") throw new ProductError("INVALID_BARCODE");
    const s = input.suggestion;
    const name = input.name ?? s?.name;
    if (!name) throw new ProductError("INVALID_ARGUMENT", { message: "name required (confirm or type it)" });
    let barcode: BarcodeRecord | undefined;
    const result = await this.catalog.createProductInternal(
      {
        name,
        type: input.type ?? "STOCK_ITEM",
        ...(s?.brand ? { brand: s.brand } : {}),
        ...(input.categoryId ? { categoryId: input.categoryId } : {}),
        ...(s?.description ? { descriptions: { [this.k.ctx.locale?.slice(0, 2) ?? "fr"]: s.description } } : {}),
        ...(s ? { sourceRef: { provider: s.provider, reference: s.reference, ...(s.license ? { license: s.license } : {}) } } : {}),
        variants: [{ sku: input.sku, ...(input.variant ?? {}) }],
      },
      { ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}) },
      async (tx, r) => {
        barcode = await this.addInternal({ variantId: r.variants[0]!.id, code: input.code, role: code.scheme === "INTERNAL" ? "INTERNAL" : "PRIMARY", primary: true, source: s ? "DIRECTORY" : "SCAN" }, {}, tx);
        (r as ProductWithVariants & { barcode?: BarcodeRecord }).barcode = barcode;
      },
    );
    const withBarcode = result as ProductWithVariants & { barcode?: BarcodeRecord };
    return { ...result, barcode: withBarcode.barcode ?? barcode! };
  }
}
