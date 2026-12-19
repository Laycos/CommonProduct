/**
 * Exact decimal arithmetic on bigint. Amounts and quantities travel as decimal
 * strings in contracts ("12.500") and are never represented as binary floats
 * in calculations.
 */
import { ProductError } from "../contracts/errors.js";

export type RoundingMode = "HALF_UP" | "HALF_EVEN" | "DOWN" | "UP";

const DEC = /^(-)?(\d+)(?:\.(\d+))?$/;

/** Parses a decimal string at `scale` digits. Rejects (never rounds) excess precision. */
export function parseScaled(value: string, scale: number, field = "value"): bigint {
  const m = DEC.exec(typeof value === "string" ? value.trim() : "");
  if (!m) throw new ProductError("INVALID_ARGUMENT", { message: `${field} must be a decimal string`, details: { field } });
  const [, sign, int, frac = ""] = m;
  const trimmed = frac.replace(/0+$/, "");
  if (trimmed.length > scale) {
    throw new ProductError("PRECISION_EXCEEDED", { message: `${field} has more than ${scale} decimals`, details: { field, scale } });
  }
  const v = BigInt(int! + trimmed.padEnd(scale, "0"));
  return sign ? -v : v;
}

export function formatScaled(v: bigint, scale: number): string {
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const s = abs.toString().padStart(scale + 1, "0");
  const out = scale === 0 ? s : `${s.slice(0, -scale)}.${s.slice(-scale)}`;
  return neg && abs !== 0n ? `-${out}` : out;
}

/** Integer division with explicit rounding. */
export function divRound(num: bigint, den: bigint, mode: RoundingMode = "HALF_UP"): bigint {
  if (den === 0n) throw new ProductError("INVALID_ARGUMENT", { message: "division by zero" });
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  const q = num / den; // truncates toward zero
  const r = num % den;
  if (r === 0n) return q;
  const sign = num < 0n ? -1n : 1n;
  const twice = (r < 0n ? -r : r) * 2n;
  switch (mode) {
    case "DOWN":
      return q;
    case "UP":
      return q + sign;
    case "HALF_UP":
      return twice >= den ? q + sign : q;
    case "HALF_EVEN":
      if (twice > den) return q + sign;
      if (twice < den) return q;
      return q % 2n === 0n ? q : q + sign;
  }
}

export function pow10(n: number): bigint {
  return 10n ** BigInt(n);
}

/** Rescales a value from one scale to another (rounding when reducing). */
export function rescale(v: bigint, from: number, to: number, mode: RoundingMode = "HALF_UP"): bigint {
  if (to >= from) return v * pow10(to - from);
  return divRound(v, pow10(from - to), mode);
}

// ------------------------------------------------------------------ currencies

/** ISO 4217 minor units for currencies supported out of the box (extend via config). */
export const DEFAULT_CURRENCY_PRECISION: Readonly<Record<string, number>> = Object.freeze({
  EUR: 2,
  USD: 2,
  GBP: 2,
  CHF: 2,
  CAD: 2,
  MAD: 2,
  DZD: 2,
  EGP: 2,
  SAR: 2,
  AED: 2,
  TND: 3,
  LYD: 3,
  KWD: 3,
  BHD: 3,
  OMR: 3,
  JOD: 3,
  JPY: 0,
  XOF: 0,
  XAF: 0,
});

export class CurrencyRegistry {
  private readonly precision: Map<string, number>;
  constructor(extra: Record<string, number> = {}) {
    this.precision = new Map(Object.entries({ ...DEFAULT_CURRENCY_PRECISION, ...extra }));
  }
  scale(currency: string): number {
    const p = this.precision.get(currency);
    if (p === undefined) throw new ProductError("CURRENCY_NOT_SUPPORTED", { details: { currency } });
    return p;
  }
  has(currency: string): boolean {
    return this.precision.has(currency);
  }
  parse(amount: string, currency: string, field = "amount"): bigint {
    return parseScaled(amount, this.scale(currency), field);
  }
  format(minor: bigint, currency: string): string {
    return formatScaled(minor, this.scale(currency));
  }
}

// ------------------------------------------------------------------ quantities

/** All quantities are handled internally at a fixed scale of 6 decimals (exact for any unit precision ≤ 6). */
export const QTY_SCALE = 6;
export const QTY_ONE = pow10(QTY_SCALE);

export function parseQty(q: string, maxDecimals = QTY_SCALE, field = "quantity"): bigint {
  const v = parseScaled(q, maxDecimals, field);
  return v * pow10(QTY_SCALE - maxDecimals);
}

export function formatQty(v: bigint): string {
  const s = formatScaled(v, QTY_SCALE);
  return s.includes(".") ? s.replace(/\.?0+$/, "") || "0" : s;
}

export function qtyAdd(a: string, b: string): string {
  return formatQty(parseQty(a) + parseQty(b));
}
export function qtySub(a: string, b: string): string {
  return formatQty(parseQty(a) - parseQty(b));
}
export function qtyCmp(a: string, b: string): number {
  const d = parseQty(a) - parseQty(b);
  return d < 0n ? -1 : d > 0n ? 1 : 0;
}
export function qtyMin(a: string, b: string): string {
  return qtyCmp(a, b) <= 0 ? a : b;
}
export function qtyIsZero(a: string): boolean {
  return parseQty(a) === 0n;
}
export function qtyNeg(a: string): string {
  return formatQty(-parseQty(a));
}

/** amount(minor, currency scale) × qty → minor at currency scale, rounded once. */
export function mulAmountQty(unitMinor: bigint, qty: bigint, mode: RoundingMode): bigint {
  return divRound(unitMinor * qty, QTY_ONE, mode);
}
