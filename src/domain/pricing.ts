/** Deterministic pricebook selection and line computation (pure). */
import { ProductError } from "../contracts/errors.js";
import type { Discount, Pricebook, PricebookEntry } from "../contracts/pricing.js";
import { divRound, formatScaled, mulAmountQty, parseScaled, type RoundingMode } from "./decimal.js";

export function within(at: number, from?: string, to?: string): boolean {
  return (!from || Date.parse(from) <= at) && (!to || at < Date.parse(to));
}

export interface PricingContext {
  currency: string;
  channel: string;
  siteId?: string | undefined;
  customerSegment?: string | undefined;
  at: number;
}

export function bookEligible(b: Pricebook, c: PricingContext): { ok: true } | { ok: false; reason: string } {
  if (!b.active) return { ok: false, reason: "inactive" };
  if (b.currency !== c.currency) return { ok: false, reason: "currency" };
  if (!within(c.at, b.validFrom, b.validTo)) return { ok: false, reason: "dates" };
  if (b.channels.length && !b.channels.includes(c.channel)) return { ok: false, reason: "channel" };
  if (b.siteIds.length && (!c.siteId || !b.siteIds.includes(c.siteId))) return { ok: false, reason: "site" };
  if (b.customerSegments.length && (!c.customerSegment || !b.customerSegments.includes(c.customerSegment))) return { ok: false, reason: "segment" };
  return { ok: true };
}

/**
 * Ordered candidate books: explicit book (must be eligible) → eligible
 * non-standard books by priority desc → standard book of the currency.
 * Ties are kept together so that the caller can detect ambiguity per item.
 */
export function rankPricebooks(books: Pricebook[], c: PricingContext, explicitId?: string): Pricebook[][] {
  if (explicitId) {
    const b = books.find((x) => x.id === explicitId);
    if (!b) throw new ProductError("NOT_FOUND", { message: `Pricebook ${explicitId} not found` });
    const e = bookEligible(b, c);
    if (!e.ok) throw new ProductError("PRICEBOOK_NOT_ELIGIBLE", { details: { pricebookId: explicitId, reason: e.reason } });
    return [[b]];
  }
  const eligible = books.filter((b) => bookEligible(b, c).ok);
  if (!books.some((b) => b.currency === c.currency && b.active)) throw new ProductError("CURRENCY_NOT_SUPPORTED", { message: `No active pricebook in ${c.currency}`, details: { currency: c.currency } });
  const standard = eligible.filter((b) => b.isStandard);
  if (standard.length > 1) throw new ProductError("PRICEBOOK_AMBIGUOUS", { message: `Several standard pricebooks in ${c.currency}`, details: { ids: standard.map((b) => b.id) } });
  const groups = new Map<number, Pricebook[]>();
  for (const b of eligible.filter((x) => !x.isStandard)) groups.set(b.priority, [...(groups.get(b.priority) ?? []), b]);
  const ranked = [...groups.entries()].sort((a, b) => b[0] - a[0]).map(([, g]) => g.sort((x, y) => (x.id < y.id ? -1 : 1)));
  if (standard.length) ranked.push(standard);
  return ranked;
}

/** Best entry of one book for an item: SALE beats LIST when both valid; highest tier minQuantity ≤ qty. */
export function pickEntry(entries: PricebookEntry[], baseQty: bigint, at: number, qtyParse: (q: string) => bigint): PricebookEntry | null {
  const valid = entries.filter((e) => e.active && e.priceType !== "COST_REFERENCE" && within(at, e.effectiveFrom, e.effectiveTo) && qtyParse(e.minQuantity) <= baseQty);
  if (!valid.length) return null;
  valid.sort((a, b) => {
    if (a.priceType !== b.priceType) return a.priceType === "SALE" ? -1 : 1;
    const d = qtyParse(b.minQuantity) - qtyParse(a.minQuantity);
    if (d !== 0n) return d > 0n ? 1 : -1;
    return a.id < b.id ? -1 : 1;
  });
  return valid[0]!;
}

/** Two entries conflict when same item/type/tier and overlapping effective windows. */
export function overlaps(a: { effectiveFrom?: string | undefined; effectiveTo?: string | undefined }, b: { effectiveFrom?: string | undefined; effectiveTo?: string | undefined }): boolean {
  const aFrom = a.effectiveFrom ? Date.parse(a.effectiveFrom) : -Infinity;
  const aTo = a.effectiveTo ? Date.parse(a.effectiveTo) : Infinity;
  const bFrom = b.effectiveFrom ? Date.parse(b.effectiveFrom) : -Infinity;
  const bTo = b.effectiveTo ? Date.parse(b.effectiveTo) : Infinity;
  return aFrom < bTo && bFrom < aTo;
}

export interface LineAmounts {
  base: bigint;
  discount: bigint;
  net: bigint;
  tax: bigint;
  gross: bigint;
  /** Effective discount percent ×10^4. */
  discountPercent4: bigint;
}

/**
 * Line computation at currency scale. Rounding happens once per amount, per line.
 * INCLUSIVE: gross is the price; net = gross × 100 / (100 + rate).
 * EXCLUSIVE: net is the price; tax = net × rate / 100.
 */
export function computeLine(p: {
  unitPriceMinor: bigint;
  baseQty: bigint;
  taxMode: "INCLUSIVE" | "EXCLUSIVE";
  taxRate: string;
  discount?: Discount | undefined;
  scale: number;
  rounding: RoundingMode;
}): LineAmounts {
  const base = mulAmountQty(p.unitPriceMinor, p.baseQty, p.rounding);
  const rate4 = parseScaled(p.taxRate, 4, "taxRate");
  if (rate4 < 0n) throw new ProductError("INVALID_ARGUMENT", { message: "negative tax rate" });
  let discount = 0n;
  if (p.discount) {
    if (p.discount.kind === "PERCENT") {
      const pct4 = parseScaled(p.discount.value, 4, "discount");
      if (pct4 > 100n * 10000n) throw new ProductError("INVALID_ARGUMENT", { message: "discount > 100%" });
      discount = divRound(base * pct4, 100n * 10000n, p.rounding);
    } else {
      discount = parseScaled(p.discount.value, p.scale, "discount");
    }
    if (discount > base) throw new ProductError("INVALID_ARGUMENT", { message: "discount exceeds line amount" });
  }
  const after = base - discount;
  let net: bigint;
  let tax: bigint;
  let gross: bigint;
  if (p.taxMode === "INCLUSIVE") {
    gross = after;
    net = divRound(gross * 100n * 10000n, 100n * 10000n + rate4, p.rounding);
    tax = gross - net;
  } else {
    net = after;
    tax = divRound(net * rate4, 100n * 10000n, p.rounding);
    gross = net + tax;
  }
  const discountPercent4 = base === 0n ? 0n : divRound(discount * 100n * 10000n, base, "UP");
  return { base, discount, net, tax, gross, discountPercent4 };
}

export function fmt(v: bigint, scale: number): string {
  return formatScaled(v, scale);
}
