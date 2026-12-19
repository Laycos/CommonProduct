import { z } from "zod";
import type { CommandOptions, Page } from "../contracts/common.js";
import { ProductError } from "../contracts/errors.js";
import {
  CatalogInputSchema,
  ProductInputSchema,
  VariantInputSchema,
  type Catalog,
  type CatalogEntry,
  type CatalogInput,
  type Category,
  type LifecycleState,
  type Product,
  type ProductInput,
  type Variant,
  type VariantInput,
} from "../contracts/product.js";
import { assertNoCycle, type CompositionMap } from "../domain/bundle.js";
import { toCsv, parseCsv } from "../domain/csv.js";
import { parseQty } from "../domain/decimal.js";
import { assertTransition } from "../domain/lifecycle.js";
import { queryTokens, searchTokens } from "../domain/text.js";
import type { Kernel } from "../infrastructure/kernel.js";
import { COLLECTIONS, type Doc, type UnitOfWork } from "../infrastructure/store.js";
import { claimUnique, lookupUnique, releaseUnique, skuKey } from "../infrastructure/unique.js";
import { parseInput } from "../infrastructure/validate.js";

export type CreateProductInput = ProductInput & { variants?: VariantInput[] };

export interface ProductWithVariants {
  product: Product;
  variants: Variant[];
}

export interface ImportRowReport {
  line: number;
  key: string;
  action: "CREATE" | "UPDATE" | "SKIP";
  errors: string[];
}
export interface ImportReport {
  dryRun: boolean;
  rows: ImportRowReport[];
  created: number;
  updated: number;
  failed: number;
}

export const CSV_COLUMNS = ["sku", "name", "type", "brand", "category_id", "unit", "unit_precision", "fiscal_category", "tracking", "tags", "description_fr", "description_en"] as const;

const stockTrackedFor = (type: Product["type"], explicit?: boolean): boolean =>
  type === "STOCK_ITEM" ? true : type === "CONSUMABLE" ? explicit ?? true : false;

export class CatalogService {
  constructor(private readonly k: Kernel) {}

  // ------------------------------------------------------------------ products

  async createProduct(input: CreateProductInput, opts: CommandOptions = {}): Promise<ProductWithVariants> {
    this.k.authorize("catalog:write");
    return this.createProductInternal(input, opts);
  }

  /** Used by catalog:write and by the guided "unknown code" draft flow. */
  async createProductInternal(input: CreateProductInput, opts: CommandOptions = {}, extra?: (tx: UnitOfWork, r: ProductWithVariants) => Promise<void>): Promise<ProductWithVariants> {
    const p = parseInput(ProductInputSchema, input, "product");
    const variants = (input.variants ?? []).map((v) => parseInput(VariantInputSchema, v, "variant"));
    if (p.type === "BUNDLE" && variants.some((v) => !v.components?.length)) throw new ProductError("INVALID_ARGUMENT", { message: "BUNDLE variants require components" });
    if (p.type !== "BUNDLE" && variants.some((v) => v.components?.length)) throw new ProductError("INVALID_ARGUMENT", { message: "components only allowed on BUNDLE" });
    if (p.type === "SERVICE" && variants.some((v) => v.tracking !== "NONE")) throw new ProductError("INVALID_ARGUMENT", { message: "services cannot be lot/serial tracked" });
    const skus = variants.map((v) => skuKey(v.sku));
    if (new Set(skus).size !== skus.length) throw new ProductError("SKU_CONFLICT", { message: "duplicate SKU in request" });
    return this.k.command("catalog.createProduct", opts.idempotencyKey, input, async (tx) => {
      const productId = this.k.newId("prd");
      const product: Omit<Product, "version" | "createdAt" | "updatedAt"> = {
        ...p,
        id: productId,
        dataSpaceId: this.k.ctx.dataSpaceId,
        tenantId: this.k.ctx.tenantId,
        state: "DRAFT",
        used: false,
        stateHistory: [{ from: null, to: "DRAFT", at: tx.now, actorId: this.k.actorId }],
        searchTokens: searchTokens(p.name, p.brand, ...variants.map((v) => v.sku)),
      };
      if (p.categoryId) await tx.require(COLLECTIONS.categories, p.categoryId, "category");
      const created = tx.create(COLLECTIONS.products, productId, product);
      const out: Variant[] = [];
      for (const v of variants) out.push(await this.writeNewVariant(tx, created, v));
      this.k.emit(tx, { type: "ProductCreated", aggregateType: "Product", aggregateId: productId, aggregateVersion: 1, payload: { productId, variantIds: out.map((v) => v.id) } });
      this.k.audit(tx, { action: "product.create", target: { type: "Product", id: productId }, after: { name: p.name, type: p.type, skus } });
      const result = { product: created as Product, variants: out };
      if (extra) await extra(tx, result);
      return result;
    });
  }

  private async compositionMap(tx: UnitOfWork, ids: string[]): Promise<CompositionMap> {
    const map = new Map<string, Array<{ variantId: string; quantity: string }>>();
    let frontier = ids;
    for (let depth = 0; depth < 9 && frontier.length; depth++) {
      const docs = await tx.getMany<Variant>(COLLECTIONS.variants, frontier);
      const next: string[] = [];
      for (const id of frontier) {
        const d = docs.get(id);
        if (!d) throw new ProductError("NOT_FOUND", { message: `component variant ${id} not found` });
        if (d.composition) {
          map.set(id, d.composition.components);
          next.push(...d.composition.components.map((c) => c.variantId).filter((x) => !map.has(x)));
        }
      }
      frontier = [...new Set(next)];
    }
    return map;
  }

  private async writeNewVariant(tx: UnitOfWork, product: Doc<Product> | Product, v: z.infer<typeof VariantInputSchema>): Promise<Variant> {
    const id = this.k.newId("var");
    await claimUnique(tx, "SKU", skuKey(v.sku), id, "SKU_CONFLICT");
    for (const c of v.unitConversions) {
      if (c.code === product.unit.code) throw new ProductError("INVALID_ARGUMENT", { message: "conversion unit equals base unit" });
    }
    let composition: Variant["composition"];
    if (v.components?.length) {
      for (const c of v.components) parseQty(c.quantity);
      const map = await this.compositionMap(tx, v.components.map((c) => c.variantId));
      assertNoCycle(id, v.components, map);
      composition = { version: 1, components: v.components.map((c) => ({ variantId: c.variantId, quantity: c.quantity })) };
    }
    const { components: _c, ...rest } = v;
    void _c;
    const variant: Omit<Variant, "version" | "createdAt" | "updatedAt"> = {
      ...rest,
      sku: v.sku.trim(),
      id,
      dataSpaceId: this.k.ctx.dataSpaceId,
      productId: product.id,
      productType: product.type,
      stockTracked: stockTrackedFor(product.type, product.stockTracked),
      unit: product.unit,
      active: true,
      ...(composition ? { composition } : {}),
      searchTokens: searchTokens(v.sku, v.name, product.name),
    };
    (variant as Record<string, unknown>).aliasCodes = v.supplierAliases.map((a) => a.code.trim().toUpperCase());
    return tx.create(COLLECTIONS.variants, id, variant) as Variant;
  }

  async addVariant(productId: string, input: VariantInput, opts: CommandOptions = {}): Promise<Variant> {
    this.k.authorize("catalog:write");
    const v = parseInput(VariantInputSchema, input, "variant");
    return this.k.command("catalog.addVariant", opts.idempotencyKey, { productId, input }, async (tx) => {
      const product = await tx.require<Product>(COLLECTIONS.products, productId, "product");
      if (product.state === "ARCHIVED") throw new ProductError("INVALID_TRANSITION", { message: "archived product" });
      if (product.type === "BUNDLE" && !v.components?.length) throw new ProductError("INVALID_ARGUMENT", { message: "BUNDLE variants require components" });
      const variant = await this.writeNewVariant(tx, product, v);
      tx.update(COLLECTIONS.products, productId, { ...product, searchTokens: [...new Set([...product.searchTokens, ...searchTokens(v.sku)])].slice(0, 200) });
      this.k.audit(tx, { action: "variant.create", target: { type: "Variant", id: variant.id }, after: { sku: v.sku, productId } });
      return variant;
    });
  }

  async updateProduct(productId: string, patch: Partial<ProductInput>, opts: CommandOptions = {}): Promise<Product> {
    this.k.authorize("catalog:write");
    const allowed = ProductInputSchema.partial().omit({ type: true }).strict();
    const p = parseInput(allowed, patch, "product patch");
    return this.k.command("catalog.updateProduct", opts.idempotencyKey, { productId, patch, v: opts.expectedVersion }, async (tx) => {
      const cur = await tx.require<Product>(COLLECTIONS.products, productId, "product");
      if (opts.expectedVersion !== undefined && cur.version !== opts.expectedVersion) throw new ProductError("VERSION_CONFLICT", { details: { expected: opts.expectedVersion, actual: cur.version } });
      if (p.unit && cur.used && (p.unit.code !== cur.unit.code || p.unit.precision !== cur.unit.precision)) {
        throw new ProductError("PRODUCT_IN_USE", { message: "base unit cannot change once stock/sales exist" });
      }
      if (p.categoryId) await tx.require(COLLECTIONS.categories, p.categoryId, "category");
      const next = { ...cur, ...p };
      next.searchTokens = searchTokens(next.name, next.brand, ...cur.searchTokens.filter((t) => t.length > 12));
      const saved = tx.update(COLLECTIONS.products, productId, next);
      this.k.emit(tx, { type: "ProductUpdated", aggregateType: "Product", aggregateId: productId, aggregateVersion: tx.versionOf(COLLECTIONS.products, productId), payload: { fields: Object.keys(p) } });
      this.k.audit(tx, { action: "product.update", target: { type: "Product", id: productId }, before: pick(cur, Object.keys(p)), after: p as Record<string, unknown> });
      return saved;
    });
  }

  async updateVariant(variantId: string, patch: Partial<VariantInput>, opts: CommandOptions = {}): Promise<Variant> {
    this.k.authorize("catalog:write");
    const p = parseInput(VariantInputSchema.partial().omit({ components: true, tracking: true }).strict(), patch, "variant patch");
    return this.k.command("catalog.updateVariant", opts.idempotencyKey, { variantId, patch, v: opts.expectedVersion }, async (tx) => {
      const cur = await tx.require<Variant>(COLLECTIONS.variants, variantId, "variant");
      if (opts.expectedVersion !== undefined && cur.version !== opts.expectedVersion) throw new ProductError("VERSION_CONFLICT");
      if (p.sku && skuKey(p.sku) !== skuKey(cur.sku)) {
        await claimUnique(tx, "SKU", skuKey(p.sku), variantId, "SKU_CONFLICT");
        await releaseUnique(tx, "SKU", skuKey(cur.sku), variantId);
      }
      const next = { ...cur, ...p } as Variant & { aliasCodes?: string[] };
      if (p.supplierAliases) next.aliasCodes = p.supplierAliases.map((a) => a.code.trim().toUpperCase());
      const saved = tx.update(COLLECTIONS.variants, variantId, next);
      this.k.audit(tx, { action: "variant.update", target: { type: "Variant", id: variantId }, before: pick(cur, Object.keys(p)), after: p as Record<string, unknown> });
      return saved;
    });
  }

  /** Bundle composition is versioned; past sales keep their exploded movements. */
  async setComposition(variantId: string, components: Array<{ variantId: string; quantity: string }>, opts: CommandOptions = {}): Promise<Variant> {
    this.k.authorize("catalog:write");
    if (!components.length) throw new ProductError("INVALID_ARGUMENT", { message: "components required" });
    components.forEach((c) => {
      if (parseQty(c.quantity) <= 0n) throw new ProductError("INVALID_ARGUMENT", { message: "component quantity must be > 0" });
    });
    return this.k.command("catalog.setComposition", opts.idempotencyKey, { variantId, components }, async (tx) => {
      const cur = await tx.require<Variant>(COLLECTIONS.variants, variantId, "variant");
      if (cur.productType !== "BUNDLE") throw new ProductError("INVALID_ARGUMENT", { message: "not a bundle" });
      const map = await this.compositionMap(tx, components.map((c) => c.variantId));
      assertNoCycle(variantId, components, map);
      const composition = { version: (cur.composition?.version ?? 0) + 1, components };
      this.k.audit(tx, { action: "bundle.composition", target: { type: "Variant", id: variantId }, before: { composition: cur.composition }, after: { composition } });
      return tx.update(COLLECTIONS.variants, variantId, { ...cur, composition });
    });
  }

  async transition(productId: string, to: LifecycleState, opts: CommandOptions = {}): Promise<Product> {
    this.k.authorize(to === "ACTIVE" || to === "SUSPENDED" ? "catalog:publish" : "catalog:write");
    return this.k.command("catalog.transition", opts.idempotencyKey, { productId, to, v: opts.expectedVersion }, async (tx) => {
      const cur = await tx.require<Product>(COLLECTIONS.products, productId, "product");
      if (opts.expectedVersion !== undefined && cur.version !== opts.expectedVersion) throw new ProductError("VERSION_CONFLICT");
      assertTransition(cur.state, to);
      if (to === "ACTIVE") {
        const variants = await this.k.store.all<Variant>(COLLECTIONS.variants, [{ field: "productId", op: "==", value: productId }], 500);
        if (!variants.some((v) => v.active)) throw new ProductError("INVALID_TRANSITION", { message: "activation requires at least one active variant" });
      }
      const next = { ...cur, state: to, stateHistory: [...cur.stateHistory.slice(-49), { from: cur.state, to, at: tx.now, actorId: this.k.actorId, ...(opts.reason ? { reason: opts.reason } : {}) }] };
      const saved = tx.update(COLLECTIONS.products, productId, next);
      this.k.emit(tx, { type: "ProductStateChanged", aggregateType: "Product", aggregateId: productId, aggregateVersion: tx.versionOf(COLLECTIONS.products, productId), payload: { from: cur.state, to } });
      this.k.audit(tx, { action: "product.transition", target: { type: "Product", id: productId }, before: { state: cur.state }, after: { state: to }, ...(opts.reason ? { reason: opts.reason } : {}) });
      return saved;
    });
  }

  /** Duplicates a product as a new DRAFT with new SKUs (barcodes are not copied: they are unique). */
  async duplicateProduct(productId: string, skuMap: Record<string, string>, opts: CommandOptions = {}): Promise<ProductWithVariants> {
    this.k.authorize("catalog:write");
    const src = await this.getProduct(productId);
    if (!src) throw new ProductError("NOT_FOUND");
    const variants = src.variants.map((v) => {
      const sku = skuMap[v.sku];
      if (!sku) throw new ProductError("INVALID_ARGUMENT", { message: `new SKU required for ${v.sku}` });
      const { id: _i, productId: _p, productType: _t, stockTracked: _s, unit: _u, active: _a, composition, searchTokens: _st, version: _v, createdAt: _c, updatedAt: _up, dataSpaceId: _d, ...rest } = v as Variant & { aliasCodes?: string[] };
      delete (rest as Record<string, unknown>).aliasCodes;
      return { ...rest, sku, ...(composition ? { components: composition.components } : {}) } as VariantInput;
    });
    const { product } = src;
    return this.createProduct(
      {
        name: `${product.name}`,
        type: product.type,
        descriptions: product.descriptions,
        ...(product.brand ? { brand: product.brand } : {}),
        ...(product.manufacturer ? { manufacturer: product.manufacturer } : {}),
        ...(product.categoryId ? { categoryId: product.categoryId } : {}),
        tags: product.tags,
        unit: product.unit,
        attributes: product.attributes,
        images: product.images,
        ...(product.stockTracked !== undefined ? { stockTracked: product.stockTracked } : {}),
        variants,
      },
      opts,
    );
  }

  // ------------------------------------------------------------------ reads

  async getProduct(productId: string): Promise<ProductWithVariants | null> {
    this.k.authorize("catalog:read");
    const product = await this.k.store.get<Product>(COLLECTIONS.products, productId);
    if (!product) return null;
    const variants = await this.k.store.all<Variant>(COLLECTIONS.variants, [{ field: "productId", op: "==", value: productId }], 500);
    return { product, variants };
  }

  async getVariant(variantId: string): Promise<Variant | null> {
    this.k.authorize("catalog:read");
    return this.k.store.get<Variant>(COLLECTIONS.variants, variantId);
  }

  async getVariantBySku(sku: string): Promise<Variant | null> {
    this.k.authorize("catalog:read");
    const id = await lookupUnique(this.k.store, "SKU", skuKey(sku));
    return id ? this.k.store.get<Variant>(COLLECTIONS.variants, id) : null;
  }

  async listProducts(q: { state?: LifecycleState; categoryId?: string; tag?: string; limit?: number; cursor?: string | null } = {}): Promise<Page<Product>> {
    this.k.authorize("catalog:read");
    const filters = [
      ...(q.state ? [{ field: "state", op: "==" as const, value: q.state }] : []),
      ...(q.categoryId ? [{ field: "categoryId", op: "==" as const, value: q.categoryId }] : []),
      ...(q.tag ? [{ field: "tags", op: "array-contains" as const, value: q.tag }] : []),
    ];
    return this.k.store.list<Product>(COLLECTIONS.products, { filters, limit: q.limit ?? 50, cursor: q.cursor ?? null });
  }

  /** Name / brand / SKU search (prefix tokens). GTIN search goes through barcode.resolve. */
  async search(text: string, opts: { limit?: number; state?: LifecycleState } = {}): Promise<Product[]> {
    this.k.authorize("catalog:read");
    const tokens = queryTokens(text);
    if (!tokens.length) return [];
    const [first, ...rest] = tokens.sort((a, b) => b.length - a.length);
    const hits = await this.k.store.all<Product>(COLLECTIONS.products, [{ field: "searchTokens", op: "array-contains", value: first! }], 5000);
    return hits
      .filter((p) => rest.every((t) => p.searchTokens.includes(t)) && (!opts.state || p.state === opts.state))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, opts.limit ?? 50);
  }

  // ------------------------------------------------------------------ categories & catalogues

  async createCategory(input: { name: string; parentId?: string }, opts: CommandOptions = {}): Promise<Category> {
    this.k.authorize("catalog:write");
    const p = parseInput(z.object({ name: z.string().trim().min(1).max(120), parentId: z.string().optional() }), input, "category");
    return this.k.command("catalog.createCategory", opts.idempotencyKey, input, async (tx) => {
      let path: string[] = [];
      if (p.parentId) {
        const parent = await tx.require<Category>(COLLECTIONS.categories, p.parentId, "category");
        path = [...parent.path, parent.id];
        if (path.length > 8) throw new ProductError("INVALID_ARGUMENT", { message: "category tree too deep" });
      }
      const id = this.k.newId("cat");
      return tx.create(COLLECTIONS.categories, id, { id, dataSpaceId: this.k.ctx.dataSpaceId, name: p.name, parentId: p.parentId ?? null, path }) as Category;
    });
  }

  async listCategories(): Promise<Category[]> {
    this.k.authorize("catalog:read");
    return this.k.store.all<Category>(COLLECTIONS.categories, [], 5000);
  }

  async createCatalog(input: CatalogInput, opts: CommandOptions = {}): Promise<Catalog> {
    this.k.authorize("catalog:publish");
    const c = parseInput(CatalogInputSchema, input, "catalog");
    return this.k.command("catalog.createCatalog", opts.idempotencyKey, input, async (tx) => {
      const id = this.k.newId("ctl");
      await claimUnique(tx, "CATALOG", c.code.toUpperCase(), id, "INVALID_ARGUMENT");
      return tx.create(COLLECTIONS.catalogs, id, { ...c, id, dataSpaceId: this.k.ctx.dataSpaceId }) as Catalog;
    });
  }

  /** Publication is independent from lifecycle state and stock availability. */
  async publish(
    catalogId: string,
    productId: string,
    options: { visibility?: "VISIBLE" | "HIDDEN"; productGroup?: string; restrictions?: { channels?: string[]; siteIds?: string[] } } = {},
    opts: CommandOptions = {},
  ): Promise<CatalogEntry> {
    this.k.authorize("catalog:publish");
    return this.k.command("catalog.publish", opts.idempotencyKey, { catalogId, productId, options }, async (tx) => {
      await tx.require(COLLECTIONS.catalogs, catalogId, "catalog");
      const product = await tx.require<Product>(COLLECTIONS.products, productId, "product");
      if (product.state === "ARCHIVED" || product.state === "DRAFT") throw new ProductError("INVALID_TRANSITION", { message: `cannot publish a ${product.state} product` });
      const id = `${catalogId}__${productId}`.slice(0, 128);
      const cur = await tx.get<CatalogEntry>(COLLECTIONS.catalogEntries, id);
      const entry = {
        id,
        dataSpaceId: this.k.ctx.dataSpaceId,
        catalogId,
        productId,
        published: true,
        visibility: options.visibility ?? "VISIBLE",
        ...(options.productGroup ? { productGroup: options.productGroup } : {}),
        ...(options.restrictions ? { restrictions: options.restrictions } : {}),
        publishedAt: tx.now,
      };
      const saved = (cur ? tx.update(COLLECTIONS.catalogEntries, id, { ...cur, ...entry }) : tx.create(COLLECTIONS.catalogEntries, id, entry)) as CatalogEntry;
      this.k.emit(tx, { type: "ProductPublished", aggregateType: "CatalogEntry", aggregateId: id, aggregateVersion: tx.versionOf(COLLECTIONS.catalogEntries, id), payload: { catalogId, productId, published: true } });
      return saved;
    });
  }

  async unpublish(catalogId: string, productId: string, opts: CommandOptions = {}): Promise<CatalogEntry> {
    this.k.authorize("catalog:publish");
    return this.k.command("catalog.unpublish", opts.idempotencyKey, { catalogId, productId }, async (tx) => {
      const id = `${catalogId}__${productId}`.slice(0, 128);
      const cur = await tx.require<CatalogEntry>(COLLECTIONS.catalogEntries, id, "catalog entry");
      const saved = tx.update(COLLECTIONS.catalogEntries, id, { ...cur, published: false });
      this.k.emit(tx, { type: "ProductPublished", aggregateType: "CatalogEntry", aggregateId: id, aggregateVersion: tx.versionOf(COLLECTIONS.catalogEntries, id), payload: { catalogId, productId, published: false } });
      return saved;
    });
  }

  /**
   * Browses a catalogue with facets on filterable attributes, brand and
   * category; sorting and offset-free cursor pagination over the result.
   */
  async browse(
    catalogId: string,
    q: { channel?: string; siteId?: string; text?: string; facets?: Record<string, string>; sort?: "name" | "updated"; limit?: number; offset?: number } = {},
  ): Promise<{ items: Product[]; total: number; facets: Record<string, Record<string, number>> }> {
    this.k.authorize("catalog:read");
    const catalog = await this.k.store.get<Catalog>(COLLECTIONS.catalogs, catalogId);
    if (!catalog) throw new ProductError("NOT_FOUND");
    const entries = (await this.k.store.all<CatalogEntry>(COLLECTIONS.catalogEntries, [{ field: "catalogId", op: "==", value: catalogId }], 20000)).filter(
      (e) =>
        e.published &&
        e.visibility === "VISIBLE" &&
        (!q.channel || !e.restrictions?.channels?.length || e.restrictions.channels.includes(q.channel)) &&
        (!q.siteId || !e.restrictions?.siteIds?.length || e.restrictions.siteIds.includes(q.siteId)),
    );
    const products = [...(await this.k.store.getMany<Product>(COLLECTIONS.products, entries.map((e) => e.productId))).values()].filter((p) => p.state !== "ARCHIVED");
    const tokens = q.text ? queryTokens(q.text) : [];
    const textMatched = products.filter((p) => tokens.every((t) => p.searchTokens.includes(t)));
    const facetKeys = ["brand", "categoryId", ...catalog.filterableAttributes];
    const valueOf = (p: Product, key: string): string | undefined => {
      if (key === "brand") return p.brand;
      if (key === "categoryId") return p.categoryId;
      const a = p.attributes[key];
      return a ? String(Array.isArray(a.value) ? a.value.join("|") : a.value) : undefined;
    };
    const filtered = textMatched.filter((p) => Object.entries(q.facets ?? {}).every(([k, v]) => valueOf(p, k) === v));
    const facets: Record<string, Record<string, number>> = {};
    for (const key of facetKeys) {
      facets[key] = {};
      for (const p of filtered) {
        const v = valueOf(p, key);
        if (v !== undefined) facets[key]![v] = (facets[key]![v] ?? 0) + 1;
      }
    }
    filtered.sort((a, b) => (q.sort === "updated" ? b.updatedAt.localeCompare(a.updatedAt) : a.name.localeCompare(b.name)));
    const offset = q.offset ?? 0;
    return { items: filtered.slice(offset, offset + (q.limit ?? 50)), total: filtered.length, facets };
  }

  // ------------------------------------------------------------------ CSV

  async exportCsv(delimiter = ","): Promise<string> {
    this.k.authorize("catalog:read");
    const products = await this.k.store.all<Product>(COLLECTIONS.products, [], 50000);
    const variants = await this.k.store.all<Variant>(COLLECTIONS.variants, [], 100000);
    const byId = new Map(products.map((p) => [p.id, p]));
    const rows: unknown[][] = [[...CSV_COLUMNS]];
    for (const v of variants.sort((a, b) => a.sku.localeCompare(b.sku))) {
      const p = byId.get(v.productId);
      if (!p) continue;
      rows.push([v.sku, p.name, p.type, p.brand ?? "", p.categoryId ?? "", p.unit.code, p.unit.precision, v.fiscalCategory, v.tracking, p.tags.join("|"), p.descriptions.fr ?? "", p.descriptions.en ?? ""]);
    }
    return toCsv(rows, delimiter);
  }

  /**
   * CSV import keyed by SKU (stable key → deduplication). `dryRun` validates
   * everything and reports per line without writing. Existing SKUs are
   * updated (name/brand/tags/descriptions) only in mode "upsert".
   */
  async importCsv(text: string, options: { dryRun?: boolean; mode?: "create" | "upsert"; maxRows?: number } = {}): Promise<ImportReport> {
    this.k.authorize("catalog:import");
    const dryRun = options.dryRun ?? true;
    const mode = options.mode ?? "create";
    if (text.length > 5_000_000) throw new ProductError("INVALID_ARGUMENT", { message: "file too large (5 MB max)" });
    const rows = parseCsv(text);
    if (rows.length < 2) throw new ProductError("INVALID_ARGUMENT", { message: "empty file" });
    const header = rows[0]!.map((h) => h.trim().toLowerCase());
    for (const required of ["sku", "name"]) if (!header.includes(required)) throw new ProductError("INVALID_ARGUMENT", { message: `missing column ${required}` });
    if (rows.length - 1 > (options.maxRows ?? 5000)) throw new ProductError("INVALID_ARGUMENT", { message: "too many rows" });
    const report: ImportReport = { dryRun, rows: [], created: 0, updated: 0, failed: 0 };
    const seen = new Set<string>();
    for (let i = 1; i < rows.length; i++) {
      const rec = Object.fromEntries(header.map((h, j) => [h, (rows[i]![j] ?? "").trim()]));
      const sku = rec.sku ?? "";
      const line: ImportRowReport = { line: i + 1, key: sku, action: "SKIP", errors: [] };
      report.rows.push(line);
      if (!sku) {
        line.errors.push("sku: required");
        continue;
      }
      if (seen.has(skuKey(sku))) {
        line.errors.push("sku: duplicate in file");
        continue;
      }
      seen.add(skuKey(sku));
      const formulaCols = Object.entries(rec).filter(([, v]) => /^[=+@\t\r]/.test(v) || /^-[^\d]/.test(v)).map(([k]) => k);
      if (formulaCols.length) {
        line.errors.push(...formulaCols.map((c) => `${c}: formula-like value refused`));
        continue;
      }
      const type = (rec.type || "STOCK_ITEM").toUpperCase();
      const input: CreateProductInput = {
        name: rec.name ?? "",
        type: type as Product["type"],
        ...(rec.brand ? { brand: rec.brand } : {}),
        ...(rec.category_id ? { categoryId: rec.category_id } : {}),
        unit: { code: (rec.unit || "EA").toUpperCase(), precision: rec.unit_precision ? Number(rec.unit_precision) : 0 },
        tags: rec.tags ? rec.tags.split("|").map((t) => t.trim()).filter(Boolean) : [],
        descriptions: { ...(rec.description_fr ? { fr: rec.description_fr } : {}), ...(rec.description_en ? { en: rec.description_en } : {}) },
        variants: [{ sku, fiscalCategory: rec.fiscal_category || "standard", tracking: (rec.tracking || "NONE").toUpperCase() as Variant["tracking"] }],
      };
      const pr = ProductInputSchema.safeParse(input);
      const vr = VariantInputSchema.safeParse(input.variants![0]);
      if (!pr.success) line.errors.push(...pr.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`));
      if (!vr.success) line.errors.push(...vr.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`));
      if (type === "BUNDLE") line.errors.push("type: BUNDLE cannot be imported by CSV (composition required)");
      if (line.errors.length) continue;
      const existing = await this.getVariantBySku(sku);
      if (existing) {
        if (mode !== "upsert") {
          line.errors.push("sku: already exists");
          continue;
        }
        line.action = "UPDATE";
        if (!dryRun) {
          try {
            await this.updateProduct(
              existing.productId,
              { name: input.name, ...(input.brand ? { brand: input.brand } : {}), tags: input.tags ?? [], descriptions: input.descriptions ?? {} },
              { idempotencyKey: `csv-upd-${skuKey(sku)}-${text.length}-${i}` },
            );
          } catch (e) {
            line.errors.push(e instanceof ProductError ? e.code : "UNKNOWN");
            line.action = "SKIP";
            continue;
          }
        }
        report.updated++;
      } else {
        line.action = "CREATE";
        if (!dryRun) {
          try {
            await this.createProduct(input, { idempotencyKey: `csv-new-${skuKey(sku)}` });
          } catch (e) {
            line.errors.push(e instanceof ProductError ? `${e.code}: ${e.message}` : "UNKNOWN");
            line.action = "SKIP";
            continue;
          }
        }
        report.created++;
      }
    }
    report.failed = report.rows.filter((r) => r.errors.length).length;
    return report;
  }
}

function pick(o: object, keys: string[]): Record<string, unknown> {
  const r: Record<string, unknown> = {};
  for (const k of keys) r[k] = (o as Record<string, unknown>)[k];
  return r;
}
