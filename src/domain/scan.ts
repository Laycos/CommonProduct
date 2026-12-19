/**
 * Barcode core: normalization and classification of raw scanner/camera/manual
 * input. Pure, deterministic, SSR-safe. Never opens URLs, never fetches.
 */
import { isRestrictedCirculation, isValidGtin, toGtin14, upcEToUpcA } from "./gtin.js";

export type ScanSource = "hid_or_keyboard" | "camera" | "manual";

export type Symbology =
  | "EAN_13"
  | "EAN_8"
  | "UPC_A"
  | "UPC_E"
  | "ITF_14"
  | "CODE_128"
  | "GS1_128"
  | "CODE_39"
  | "QR_CODE"
  | "DATA_MATRIX"
  | "GS1_DATAMATRIX"
  | "UNKNOWN";

export type BarcodeScheme = "GTIN" | "GS1_ELEMENT_STRING" | "GS1_DIGITAL_LINK" | "INTERNAL" | "TEXT" | "URL";

export interface Gs1Data {
  gtin14?: string;
  sscc?: string;
  lot?: string;
  serial?: string;
  /** ISO date YYYY-MM-DD (day 00 → last day of month per GS1). */
  expiryDate?: string;
  bestBeforeDate?: string;
  productionDate?: string;
  /** Raw AI → value map (unknown AIs kept for traceability). */
  ais: Record<string, string>;
}

export interface ClassifiedCode {
  raw: string;
  /** Normalized text (control chars removed, AIM prefix stripped, trimmed). */
  normalized: string;
  /** Canonical lookup key: GTIN-14 for GTINs, else normalized text. */
  canonical: string;
  scheme: BarcodeScheme;
  symbology: Symbology;
  gtin14?: string;
  /** Alternative canonical keys (e.g. UPC-E expansion) that must also be checked for ambiguity. */
  alternates: string[];
  restrictedCirculation: boolean;
  gs1?: Gs1Data;
  /** For URL payloads: the URL text — informative only, never followed automatically. */
  url?: string;
  warnings: string[];
}

export interface NormalizeOptions {
  maxLength?: number;
  /** Symbology hint from the decoder (camera) or AIM identifier. */
  symbology?: Symbology;
  /** Prefixes identifying internal codes, e.g. ["N4A-", "INT"]. */
  internalPrefixes?: string[];
}

export class InvalidScanError extends Error {
  constructor(readonly reason: string) {
    super(`Invalid scan input: ${reason}`);
    this.name = "InvalidScanError";
  }
}

const AIM: Record<string, Symbology> = {
  "]E0": "EAN_13",
  "]E4": "EAN_8",
  "]E1": "UPC_E",
  "]C0": "CODE_128",
  "]C1": "GS1_128",
  "]A0": "CODE_39",
  "]I1": "ITF_14",
  "]Q1": "QR_CODE",
  "]Q3": "QR_CODE",
  "]d1": "DATA_MATRIX",
  "]d2": "GS1_DATAMATRIX",
};

const GS = "\u001d";

/** Fixed-length GS1 AIs (value length excluding AI). Others are variable up to the given max. */
const AI_FIXED: Record<string, number> = { "00": 18, "01": 14, "02": 14, "11": 6, "12": 6, "13": 6, "15": 6, "16": 6, "17": 6, "20": 2 };
const AI_VAR_MAX: Record<string, number> = { "10": 20, "21": 20, "22": 20, "30": 8, "37": 8, "240": 30, "241": 30, "250": 30, "400": 30, "90": 30, "91": 90, "92": 90, "93": 90, "94": 90, "95": 90, "96": 90, "97": 90, "98": 90, "99": 90 };

function aiLength(data: string, i: number): { ai: string; fixed?: number; max?: number } | null {
  // measure AIs 310n–369n are fixed 6 digits with 4-digit AI
  const four = data.slice(i, i + 4);
  if (/^3[1-6]\d\d$/.test(four)) return { ai: four, fixed: 6 };
  const three = data.slice(i, i + 3);
  if (three in AI_VAR_MAX) return { ai: three, max: AI_VAR_MAX[three]! };
  const two = data.slice(i, i + 2);
  if (two in AI_FIXED) return { ai: two, fixed: AI_FIXED[two]! };
  if (two in AI_VAR_MAX) return { ai: two, max: AI_VAR_MAX[two]! };
  return null;
}

function gs1Date(v: string): string | undefined {
  if (!/^\d{6}$/.test(v)) return undefined;
  const yy = Number(v.slice(0, 2));
  // GS1 century rule (simplified sliding window around 2000–2049 / 1950–1999)
  const year = yy >= 51 ? 1900 + yy : 2000 + yy;
  const month = Number(v.slice(2, 4));
  let day = Number(v.slice(4, 6));
  if (month < 1 || month > 12) return undefined;
  if (day === 0) day = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > lastDay) return undefined;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function finishGs1(ais: Record<string, string>): Gs1Data {
  const out: Gs1Data = { ais };
  if (ais["01"] && isValidGtin(ais["01"])) out.gtin14 = ais["01"];
  if (ais["00"]) out.sscc = ais["00"];
  if (ais["10"]) out.lot = ais["10"];
  if (ais["21"]) out.serial = ais["21"];
  const exp = ais["17"] ? gs1Date(ais["17"]) : undefined;
  if (exp) out.expiryDate = exp;
  const bb = ais["15"] ? gs1Date(ais["15"]) : undefined;
  if (bb) out.bestBeforeDate = bb;
  const prod = ais["11"] ? gs1Date(ais["11"]) : undefined;
  if (prod) out.productionDate = prod;
  return out;
}

/** Parses "(01)09506000134352(10)ABC" human-readable form. */
export function parseGs1Parenthesized(text: string): Gs1Data | null {
  if (!/^\(\d{2,4}\)/.test(text)) return null;
  const ais: Record<string, string> = {};
  const re = /\((\d{2,4})\)([^()]*)/g;
  let m: RegExpExecArray | null;
  let consumed = 0;
  while ((m = re.exec(text))) {
    ais[m[1]!] = m[2]!;
    consumed += m[0].length;
  }
  if (consumed !== text.length) return null;
  return finishGs1(ais);
}

/** Parses an unbracketed GS1 element string with FNC1/GS separators (scanner output). */
export function parseGs1ElementString(data: string): Gs1Data | null {
  const ais: Record<string, string> = {};
  let i = 0;
  while (i < data.length) {
    if (data[i] === GS) {
      i++;
      continue;
    }
    const spec = aiLength(data, i);
    if (!spec) return null;
    i += spec.ai.length;
    let value: string;
    if (spec.fixed !== undefined) {
      value = data.slice(i, i + spec.fixed);
      if (value.length !== spec.fixed) return null;
      i += spec.fixed;
    } else {
      const end = data.indexOf(GS, i);
      const stop = end === -1 ? data.length : end;
      value = data.slice(i, stop);
      if (value.length === 0 || value.length > spec.max!) return null;
      i = stop;
    }
    ais[spec.ai] = value;
  }
  return Object.keys(ais).length ? finishGs1(ais) : null;
}

/** GS1 Digital Link (https://id.gs1.org/01/{gtin}/10/{lot}?17=YYMMDD). The URL is parsed, never opened. */
export function parseGs1DigitalLink(text: string): Gs1Data | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const segs = url.pathname.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  const idx = segs.findIndex((s, k) => (s === "01" || s === "gtin") && /^\d{8,14}$/.test(segs[k + 1] ?? ""));
  if (idx === -1) return null;
  const ais: Record<string, string> = {};
  for (let k = idx; k + 1 < segs.length; k += 2) ais[segs[k] === "gtin" ? "01" : segs[k]!] = segs[k + 1]!;
  url.searchParams.forEach((v, key) => {
    if (/^\d{2,4}$/.test(key)) ais[key] = v;
  });
  if (ais["01"]) ais["01"] = ais["01"].padStart(14, "0");
  return finishGs1(ais);
}

/**
 * Normalizes raw input. Throws InvalidScanError for empty/oversized/binary input.
 * Two identical scans are two events: no deduplication happens here.
 */
export function classifyCode(raw: string, opts: NormalizeOptions = {}): ClassifiedCode {
  const maxLength = opts.maxLength ?? 512;
  if (typeof raw !== "string") throw new InvalidScanError("not a string");
  let text = raw;
  let symbology: Symbology = opts.symbology ?? "UNKNOWN";
  const warnings: string[] = [];
  // AIM symbology identifier
  const aim = AIM[text.slice(0, 3)];
  if (aim) {
    symbology = aim;
    text = text.slice(3);
  }
  // strip HID suffixes/prefixes (CR, LF, TAB) but keep GS (FNC1) for GS1 parsing
  text = text.replace(/^[\r\n\t ]+|[\r\n\t ]+$/g, "");
  if (/[\u0000-\u001c\u001e\u001f\u007f]/.test(text)) throw new InvalidScanError("control characters");
  if (text.length === 0) throw new InvalidScanError("empty");
  if (text.length > maxLength) throw new InvalidScanError(`longer than ${maxLength}`);
  const normalized = text.replace(/\u001d/g, GS);
  const base = { raw, normalized, symbology, alternates: [] as string[], warnings, restrictedCirculation: false };

  // Pure digits: GTIN family
  if (/^\d+$/.test(normalized)) {
    if (isValidGtin(normalized)) {
      const gtin14 = toGtin14(normalized);
      const alternates: string[] = [];
      if (normalized.length === 8 && (symbology === "UNKNOWN" || symbology === "UPC_E")) {
        const upca = upcEToUpcA(normalized);
        if (upca) {
          if (symbology === "UPC_E") return { ...base, canonical: toGtin14(upca), scheme: "GTIN", gtin14: toGtin14(upca), restrictedCirculation: isRestrictedCirculation(toGtin14(upca)) };
          alternates.push(toGtin14(upca));
        }
      }
      if (symbology === "UNKNOWN") symbology = normalized.length === 13 ? "EAN_13" : normalized.length === 12 ? "UPC_A" : normalized.length === 8 ? "EAN_8" : "ITF_14";
      return { ...base, symbology, canonical: gtin14, scheme: "GTIN", gtin14, alternates, restrictedCirculation: isRestrictedCirculation(gtin14) };
    }
    if (normalized.length === 8 && symbology === "UPC_E") {
      const upca = upcEToUpcA(normalized);
      if (upca) return { ...base, canonical: toGtin14(upca), scheme: "GTIN", gtin14: toGtin14(upca), restrictedCirculation: isRestrictedCirculation(toGtin14(upca)) };
    }
    if ([8, 12, 13, 14].includes(normalized.length)) warnings.push("GTIN_CHECK_DIGIT_INVALID");
    // GS1 element string without separators, e.g. 0109506000134352 17 251231 10 ABC
    if (normalized.startsWith("01") && normalized.length > 16) {
      const gs1 = parseGs1ElementString(normalized);
      if (gs1?.gtin14) return gs1Result(base, gs1, symbology === "UNKNOWN" ? "GS1_128" : symbology);
    }
  }
  if (normalized.includes(GS) || symbology === "GS1_128" || symbology === "GS1_DATAMATRIX") {
    const gs1 = parseGs1ElementString(normalized);
    if (gs1?.gtin14) return gs1Result(base, gs1, symbology);
  }
  const paren = parseGs1Parenthesized(normalized);
  if (paren?.gtin14) return gs1Result(base, paren, symbology === "UNKNOWN" ? "GS1_128" : symbology);
  if (/^https?:\/\//i.test(normalized)) {
    const dl = parseGs1DigitalLink(normalized);
    if (dl?.gtin14) return { ...gs1Result(base, dl, symbology === "UNKNOWN" ? "QR_CODE" : symbology), scheme: "GS1_DIGITAL_LINK", url: normalized };
    return { ...base, canonical: normalized, scheme: "URL", url: normalized, warnings: [...warnings, "URL_NOT_FOLLOWED"] };
  }
  const internal = (opts.internalPrefixes ?? []).some((p) => normalized.toUpperCase().startsWith(p.toUpperCase()));
  return {
    ...base,
    symbology: symbology === "UNKNOWN" ? "CODE_128" : symbology,
    canonical: internal ? normalized.toUpperCase() : normalized,
    scheme: internal ? "INTERNAL" : "TEXT",
  };
}

function gs1Result(base: Omit<ClassifiedCode, "canonical" | "scheme">, gs1: Gs1Data, symbology: Symbology): ClassifiedCode {
  const gtin14 = gs1.gtin14!;
  return { ...base, symbology, canonical: gtin14, scheme: "GS1_ELEMENT_STRING", gtin14, gs1, restrictedCirculation: isRestrictedCirculation(gtin14) };
}
