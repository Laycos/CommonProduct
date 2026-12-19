import type { CommandOptions } from "../contracts/common.js";
import { ProductError } from "../contracts/errors.js";
import {
  PricebookEntryInputSchema,
  PricebookInputSchema,
  QuoteRequestSchema,
  type Pricebook,
  type PricebookEntry,
  type PricebookEntryInput,
  type PricebookInput,
  type Quote,
  type QuoteLine,
  type QuoteRequest,
} from "../contracts/pricing.js";
import type { Product, Variant } from "../contracts/product.js";
import { formatQty, parseQty, parseScaled, pow10, QTY_SCALE } from "../domain/decimal.js";
import { fingerprint } from "../domain/hash.js";
import { isSellable } from "../domain/lifecycle.js";
import { computeLine, fmt, overlaps, pickEntry, rankPricebooks, within } from "../domain/pricing.js";
import type { Kernel } from "../infrastructure/kernel.js";
import { COLLECTIONS } from "../infrastructure/store.js";
import { claimUnique, releaseUnique } from "../infrastructure/unique.js";
import { parseInput } from "../infrastructure/validate.js";

export const PRICING_DISCLAIMER = "Montants calculés selon la configuration fiscale fournie par l'application ; ce moteur ne constitue pas une validation fiscale.";

/** Exact conversion of a quantity expressed in an alternative unit into the base unit. */
export function toBaseQuantity(variant: Pick<Variant, "unit" | "unitConversions">, quantity: string, unit?: string): bigint {
  if (!unit || unit === variant.unit.code) return parseQty(quantity, variant.unit.precision);
  const conv = variant.unitConversions.find((c) => c.code === unit);
  if (!conv) throw new ProductError("INVALID_ARGUMENT", { message: `unit ${unit} not defined for this variant` });
  const q = parseQty(quantity, conv.precision);
  const num = q * BigInt(conv.numerator);
  const den = BigInt(conv.denominator ?? 1);
  if (num % den !== 0n) throw new ProductError("UNIT_CONVERSION_INEXACT", { details: { unit, quantity } });
  const base = num / den;
  // must be representable in the base unit precision
  const step = pow10(QTY_SCALE - variant.unit.precision);
  if (base % step !== 0n) throw new ProductError("UNIT_CONVERSION_INEXACT", { message: "converted quantity exceeds base unit precision", details: { unit, quantity } });
  return base;
}

type ParsedQuoteRequest = ReturnType<typeof QuoteRequestSchema.parse>;

export class PricingService {
  constructor(private readonly k: Kernel) {}

  // ------------------------------------------------------------------ pricebooks

  async createPricebook(input: PricebookInput, opts: CommandOptions = {}): Promise<Pricebook> {
    this.k.authorize("pricing:write");
    const p = parseInput(PricebookInputSchema, input, "pricebook");
    this.k.currencies.scale(p.currency);
    return this.k.command("pricing.createPricebook", opts.idempotencyKey, input, async (tx) => {
      const id = this.k.newId("pb");
      if (p.isStandard && p.active) await claimUnique(tx, "STANDARD_PRICEBOOK", p.currency, id, "PRICEBOOK_AMBIGUOUS");
      const saved = tx.create(COLLECTIONS.pricebooks, id, { ...p, id, dataSpaceId: this.k.ctx.dataSpaceId }) as Pricebook;
      this.k.audit(tx, { action: "pricebook.create", target: { type: "Pricebook", id }, after: { ...p } });
      return saved;
    });
  }

  async updatePricebook(id: string, patch: Partial<PricebookInput>, opts: CommandOptions = {}): Promise<Pricebook> {
    this.k.authorize("pricing:write");
    const p = parseInput(PricebookInputSchema.partial().omit({ currency: true }).strict(), patch, "pricebook patch");
    return this.k.command("pricing.updatePricebook", opts.idempotencyKey, { id, patch, v: opts.expectedVersion }, async (tx) => {
      const cur = await tx.require<Pricebook>(COLLECTIONS.pricebooks, id, "pricebook");
      if (opts.expectedVersion !== undefined && cur.version !== opts.expectedVersion) throw new ProductError("VERSION_CONFLICT");
      const next = { ...cur, ...p };
      const wasStd = cur.isStandard && cur.active;
      const isStd = next.isStandard && next.active;
      if (isStd && !wasStd) await claimUnique(tx, "STANDARD_PRICEBOOK", cur.currency, id, "PRICEBOOK_AMBIGUOUS");
      if (wasStd && !isStd) await releaseUnique(tx, "STANDARD_PRICEBOOK", cur.currency, id);
      this.k.audit(tx, { action: "pricebook.update", target: { type: "Pricebook", id }, before: { ...cur }, after: p as Record<string, unknown>, ...(opts.reason ? { reason: opts.reason } : {}) });
      return tx.update(COLLECTIONS.pricebooks, id, next);
    });
  }

  async listPricebooks(): Promise<Pricebook[]> {
    this.k.authorize("pricing:read");
    return this.k.store.all<Pricebook>(COLLECTIONS.pricebooks, [], 2000);
  }

  /** Adds a price entry. Overlapping windows for the same item/type/tier are refused. */
  async addEntry(input: PricebookEntryInput, opts: CommandOptions = {}): Promise<PricebookEntry> {
    this.k.authorize("pricing:write");
    const e = parseInput(PricebookEntryInputSchema, input, "price entry");
    if (e.effectiveFrom && e.effectiveTo && Date.parse(e.effectiveFrom) >= Date.parse(e.effectiveTo)) throw new ProductError("INVALID_ARGUMENT", { message: "effectiveFrom must precede effectiveTo" });
    return this.k.command("pricing.addEntry", opts.idempotencyKey, input, async (tx) => {
      const book = await tx.require<Pricebook>(COLLECTIONS.pricebooks, e.pricebookId, "pricebook");
      const scale = this.k.currencies.scale(book.currency);
      parseScaled(e.price, scale, "price");
      if (e.maxDiscountAmount) parseScaled(e.maxDiscountAmount, scale, "maxDiscountAmount");
      const variant = await tx.require<Variant>(COLLECTIONS.variants, e.variantId, "variant");
      parseQty(e.minQuantity, variant.unit.precision, "minQuantity");
      // Open-start entries start now: an entry never rewrites the past (sales/quotes keep their snapshot).
      const eff = { ...e, effectiveFrom: e.effectiveFrom ?? tx.now };
      if (eff.effectiveTo && Date.parse(eff.effectiveFrom) >= Date.parse(eff.effectiveTo)) throw new ProductError("INVALID_ARGUMENT", { message: "effectiveTo is in the past" });
      const siblings = await this.k.store.all<PricebookEntry>(COLLECTIONS.priceEntries, [{ field: "variantId", op: "==", value: e.variantId }], 2000);
      const clash = siblings.find(
        (s) => s.active && s.pricebookId === e.pricebookId && s.priceType === e.priceType && parseQty(s.minQuantity) === parseQty(e.minQuantity) && overlaps(s, eff),
      );
      if (clash) throw new ProductError("PRICEBOOK_OVERLAP", { details: { conflictingEntryId: clash.id } });
      const id = this.k.newId("pe");
      const saved = tx.create(COLLECTIONS.priceEntries, id, { ...eff, id, dataSpaceId: this.k.ctx.dataSpaceId, currency: book.currency, active: true }) as PricebookEntry;
      this.k.emit(tx, { type: "PriceChanged", aggregateType: "PricebookEntry", aggregateId: id, aggregateVersion: 1, payload: { variantId: e.variantId, pricebookId: e.pricebookId, price: e.price, currency: book.currency, priceType: e.priceType } });
      this.k.audit(tx, { action: "price.add", target: { type: "PricebookEntry", id }, after: { ...eff, currency: book.currency }, ...(opts.reason ? { reason: opts.reason } : {}) });
      return saved;
    });
  }

  /** Ends an entry at `at` (history preserved; past quotes/sales keep their snapshot). */
  async endEntry(entryId: string, at?: string, opts: CommandOptions = {}): Promise<PricebookEntry> {
    this.k.authorize("pricing:write");
    return this.k.command("pricing.endEntry", opts.idempotencyKey, { entryId, at }, async (tx) => {
      const cur = await tx.require<PricebookEntry>(COLLECTIONS.priceEntries, entryId, "price entry");
      const end = at ?? tx.now;
      const next = Date.parse(end) <= Date.parse(cur.effectiveFrom ?? "1970-01-01T00:00:00Z") ? { ...cur, active: false } : { ...cur, effectiveTo: end };
      this.k.emit(tx, { type: "PriceChanged", aggregateType: "PricebookEntry", aggregateId: entryId, aggregateVersion: tx.versionOf(COLLECTIONS.priceEntries, entryId) + 1, payload: { variantId: cur.variantId, pricebookId: cur.pricebookId, endedAt: end } });
      this.k.audit(tx, { action: "price.end", target: { type: "PricebookEntry", id: entryId }, before: { effectiveTo: cur.effectiveTo, active: cur.active }, after: { effectiveTo: next.effectiveTo, active: next.active }, ...(opts.reason ? { reason: opts.reason } : {}) });
      return tx.update(COLLECTIONS.priceEntries, entryId, next);
    });
  }

  async entriesFor(variantId: string): Promise<PricebookEntry[]> {
    this.k.authorize("pricing:read");
    return this.k.store.all<PricebookEntry>(COLLECTIONS.priceEntries, [{ field: "variantId", op: "==", value: variantId }], 2000);
  }

  // ------------------------------------------------------------------ quotes

  /** Deterministic pricing of a request at instant `at` (no persistence). */
  async price(req: ParsedQuoteRequest, at: number): Promise<{ lines: QuoteLine[]; totals: Quote["totals"]; fingerprint: string }> {
    const scale = this.k.currencies.scale(req.currency);
    this.k.assertChannel(req.channel);
    if (req.siteId) this.k.authorizeSite(req.siteId);
    const variants = await this.k.store.getMany<Variant>(COLLECTIONS.variants, req.lines.map((l) => l.variantId));
    const products = await this.k.store.getMany<Product>(COLLECTIONS.products, [...variants.values()].map((v) => v.productId));
    const books = (await this.k.store.all<Pricebook>(COLLECTIONS.pricebooks, [], 2000)).filter((b) => b.currency === req.currency || b.id === req.pricebookId);
    const ranked = rankPricebooks(books, { currency: req.currency, channel: req.channel, siteId: req.siteId, customerSegment: req.customerSegment, at }, req.pricebookId);
    const lines: QuoteLine[] = [];
    let net = 0n;
    let tax = 0n;
    let gross = 0n;
    let disc = 0n;
    const usedIds = new Set<string>();
    for (const [i, l] of req.lines.entries()) {
      const v = variants.get(l.variantId);
      const p = v ? products.get(v.productId) : undefined;
      if (!v || !p) throw new ProductError("NOT_FOUND", { message: `variant ${l.variantId} not found` });
      if (!isSellable(p.state) || !v.active || (v.activeFrom && Date.parse(v.activeFrom) > at) || (v.activeTo && Date.parse(v.activeTo) <= at)) {
        throw new ProductError("PRODUCT_NOT_SELLABLE", { details: { variantId: v.id, state: p.state } });
      }
      const baseQty = toBaseQuantity(v, l.quantity, l.unit);
      const entries = await this.k.store.all<PricebookEntry>(COLLECTIONS.priceEntries, [{ field: "variantId", op: "==", value: v.id }], 2000);
      let chosen: { book: Pricebook; entry: PricebookEntry } | null = null;
      for (const group of ranked) {
        const hits = group
          .map((book) => ({ book, entry: pickEntry(entries.filter((e) => e.pricebookId === book.id), baseQty, at, (q) => parseQty(q)) }))
          .filter((h): h is { book: Pricebook; entry: PricebookEntry } => h.entry !== null);
        if (hits.length > 1) throw new ProductError("PRICEBOOK_AMBIGUOUS", { details: { variantId: v.id, pricebookIds: hits.map((h) => h.book.id) } });
        if (hits.length === 1) {
          chosen = hits[0]!;
          break;
        }
      }
      if (!chosen) throw new ProductError("PRICE_NOT_FOUND", { details: { variantId: v.id, currency: req.currency } });
      const { book, entry } = chosen;
      if (l.discount) {
        this.k.authorize("pricing:discount");
      }
      const taxRate = this.k.taxPolicy.rateFor({ fiscalCategory: v.fiscalCategory, siteId: req.siteId, channel: req.channel, currency: req.currency, at: new Date(at) });
      const amounts = computeLine({ unitPriceMinor: parseScaled(entry.price, scale), baseQty, taxMode: entry.taxMode, taxRate, discount: l.discount, scale, rounding: this.k.rounding });
      if (l.discount && amounts.discount > 0n) {
        const maxPct4 = parseScaled(entry.maxDiscountPercent, 4);
        const overPct = amounts.discountPercent4 > maxPct4;
        const overAmt = entry.maxDiscountAmount !== undefined && amounts.discount > parseScaled(entry.maxDiscountAmount, scale);
        if ((overPct || overAmt) && !this.k.can("pricing:discount_override")) {
          throw new ProductError("DISCOUNT_NOT_AUTHORIZED", { details: { variantId: v.id, maxDiscountPercent: entry.maxDiscountPercent } });
        }
      }
      const lineId = l.lineId ?? `L${i + 1}`;
      if (usedIds.has(lineId)) throw new ProductError("INVALID_ARGUMENT", { message: `duplicate lineId ${lineId}` });
      usedIds.add(lineId);
      lines.push({
        lineId,
        variantId: v.id,
        productId: p.id,
        sku: v.sku,
        name: v.name ? `${p.name} — ${v.name}` : p.name,
        productType: p.type,
        quantity: l.quantity,
        baseQuantity: formatQty(baseQty),
        unit: l.unit ?? v.unit.code,
        pricebookId: book.id,
        entryId: entry.id,
        ruleId: `${book.id}:${entry.id}:v${entry.version}`,
        priceType: entry.priceType,
        taxMode: entry.taxMode,
        unitPrice: fmt(parseScaled(entry.price, scale), scale),
        discount: l.discount && amounts.discount > 0n ? { kind: l.discount.kind, value: l.discount.value, amount: fmt(amounts.discount, scale), ...(l.discount.reason ? { reason: l.discount.reason } : {}) } : null,
        fiscalCategory: v.fiscalCategory,
        taxRate,
        net: fmt(amounts.net, scale),
        tax: fmt(amounts.tax, scale),
        gross: fmt(amounts.gross, scale),
      });
      net += amounts.net;
      tax += amounts.tax;
      gross += amounts.gross;
      disc += amounts.discount;
    }
    const totals = { net: fmt(net, scale), tax: fmt(tax, scale), gross: fmt(gross, scale), discount: fmt(disc, scale) };
    const fp = fingerprint({ currency: req.currency, lines: lines.map(({ ruleId: _r, ...rest }) => rest), totals, tax: this.k.taxPolicy.version });
    return { lines, totals, fingerprint: fp };
  }

  /** Creates an immutable, expiring quote. Totals are recomputed server-side at commit. */
  async quote(request: QuoteRequest, opts: CommandOptions = {}): Promise<Quote> {
    this.k.authorize("pricing:read");
    const req = parseInput(QuoteRequestSchema, request, "quote request");
    const at = req.at ? Date.parse(req.at) : this.k.clock.now().getTime();
    const priced = await this.price(req, at);
    return this.k.command("pricing.quote", opts.idempotencyKey, request, async (tx) => this.saveQuote(tx, this.k.newId("qt"), 1, req, priced, at));
  }

  private saveQuote(tx: import("../infrastructure/store.js").UnitOfWork, quoteId: string, version: number, req: ParsedQuoteRequest, priced: Awaited<ReturnType<PricingService["price"]>>, at: number): Quote {
    const ttl = req.validForSeconds ?? this.k.policies.defaultQuoteTtlSeconds;
    const doc = {
      id: `${quoteId}_v${version}`,
      dataSpaceId: this.k.ctx.dataSpaceId,
      quoteId,
      quoteVersion: version,
      currency: req.currency,
      channel: req.channel,
      ...(req.siteId ? { siteId: req.siteId } : {}),
      ...(req.customerSegment ? { customerSegment: req.customerSegment } : {}),
      pricedAt: new Date(at).toISOString(),
      expiresAt: new Date(this.k.clock.now().getTime() + ttl * 1000).toISOString(),
      lines: priced.lines,
      totals: priced.totals,
      taxPolicyVersion: this.k.taxPolicy.version,
      fingerprint: priced.fingerprint,
      actorId: this.k.actorId,
      disclaimer: PRICING_DISCLAIMER,
      request: req,
    };
    return tx.create(COLLECTIONS.quotes, doc.id, doc) as unknown as Quote;
  }

  async getQuote(quoteId: string, version = 1): Promise<(Quote & { request: ParsedQuoteRequest }) | null> {
    this.k.authorize("pricing:read");
    return this.k.store.get<Quote & { request: ParsedQuoteRequest }>(COLLECTIONS.quotes, `${quoteId}_v${version}`);
  }

  /**
   * Server-side revalidation for checkout: recomputes the quote now. Returns
   * the quote if unchanged (even if expired — revalidated), otherwise stores a
   * new quote version and throws QUOTE_DIVERGED (expired) / PRICE_EXPIRED.
   */
  async revalidate(quoteId: string, version: number): Promise<{ quote: Quote & { request: ParsedQuoteRequest }; revalidated: boolean }> {
    const quote = await this.getQuote(quoteId, version);
    if (!quote) throw new ProductError("NOT_FOUND", { message: `quote ${quoteId} v${version} not found` });
    const newer = await this.getQuote(quoteId, version + 1);
    if (newer) throw new ProductError("QUOTE_DIVERGED", { message: "a newer version of this quote exists", details: { quoteId, latestVersion: newer.quoteVersion } });
    const now = this.k.clock.now().getTime();
    const expired = now > Date.parse(quote.expiresAt);
    let priced: Awaited<ReturnType<PricingService["price"]>>;
    try {
      priced = await this.price({ ...quote.request, at: undefined }, now);
    } catch (e) {
      if (expired && e instanceof ProductError) throw new ProductError("PRICE_EXPIRED", { message: `quote expired and can no longer be priced (${e.code})`, details: { cause: e.code }, cause: e });
      throw e;
    }
    if (priced.fingerprint === quote.fingerprint) return { quote, revalidated: expired };
    const next = await this.k.command("pricing.requote", `requote-${quoteId}-${version}`, { quoteId, version }, async (tx) => this.saveQuote(tx, quoteId, version + 1, { ...quote.request, at: undefined }, priced, now));
    throw new ProductError(expired ? "PRICE_EXPIRED" : "QUOTE_DIVERGED", {
      details: { quoteId, previousVersion: version, newVersion: next.quoteVersion, previousTotals: quote.totals, newTotals: next.totals },
    });
  }

  isWithin = within;
}
