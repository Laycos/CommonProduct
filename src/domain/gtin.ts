/**
 * GTIN-8/12/13/14 validation and canonicalization (GS1 General Specifications).
 * Codes are strings end-to-end: leading zeros are significant and preserved.
 */
export type GtinLength = 8 | 12 | 13 | 14;

export function gs1CheckDigit(body: string): number {
  // weights 3,1,3,1… starting from the rightmost body digit
  let sum = 0;
  for (let i = body.length - 1, w = 3; i >= 0; i--, w = w === 3 ? 1 : 3) sum += (body.charCodeAt(i) - 48) * w;
  return (10 - (sum % 10)) % 10;
}

export function isValidGtin(code: string): boolean {
  if (!/^\d+$/.test(code) || ![8, 12, 13, 14].includes(code.length)) return false;
  return gs1CheckDigit(code.slice(0, -1)) === code.charCodeAt(code.length - 1) - 48;
}

/** GTIN-14 canonical form: left-padded with zeros. UPC-A 012345678905 ≡ EAN-13 0012345678905 ≡ GTIN-14 00012345678905. */
export function toGtin14(code: string): string {
  if (!isValidGtin(code)) throw new Error(`Invalid GTIN "${code}"`);
  return code.padStart(14, "0");
}

/** Shortest standard representation for display/printing (GTIN-13 for EAN/UPC, GTIN-8 if it was one). */
export function displayGtin(gtin14: string): string {
  if (gtin14.startsWith("000000")) return gtin14.slice(6); // GTIN-8
  if (gtin14.startsWith("0")) return gtin14.slice(1); // GTIN-13 (UPC-A shows with extra leading 0)
  return gtin14;
}

/**
 * Restricted circulation numbers (in-store/variable-measure, coupons) are not
 * global trade item numbers: they must never be looked up in external
 * directories nor treated as unique across companies.
 */
export function isRestrictedCirculation(gtin14: string): boolean {
  const g13 = gtin14.slice(1);
  if (gtin14.startsWith("000000")) {
    // GTIN-8 restricted prefixes 0 and 2
    const g8 = gtin14.slice(6);
    return g8.startsWith("0") || g8.startsWith("2");
  }
  // GTIN-13 prefixes 02, 04 (company-internal), 20–29 (in-store / variable measure), 98–99 (coupons)
  return /^(02|04|2\d|98|99)/.test(g13) && !gtin14.startsWith("00000");
}

/** UPC-E (8 digits incl. number system 0/1 and check digit) → UPC-A (12 digits). */
export function upcEToUpcA(upce: string): string | null {
  if (!/^[01]\d{7}$/.test(upce)) return null;
  const ns = upce[0]!;
  const d = upce.slice(1, 7);
  const check = upce[7]!;
  const last = d[5]!;
  let body: string;
  if (last === "0" || last === "1" || last === "2") body = `${d.slice(0, 2)}${last}0000${d.slice(2, 5)}`;
  else if (last === "3") body = `${d.slice(0, 3)}00000${d.slice(3, 5)}`;
  else if (last === "4") body = `${d.slice(0, 4)}00000${d[4]}`;
  else body = `${d.slice(0, 5)}0000${last}`;
  const upca = `${ns}${body}${check}`;
  return isValidGtin(upca) ? upca : null;
}

/** Appends a GS1 check digit to a numeric body (internal/test use only — see ADR: no commercial EAN fabrication). */
export function withCheckDigit(body: string): string {
  if (!/^\d+$/.test(body)) throw new Error("numeric body expected");
  return `${body}${gs1CheckDigit(body)}`;
}
