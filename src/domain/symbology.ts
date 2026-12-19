/**
 * Barcode symbol encoders producing module sequences ("1" = bar, "0" = space).
 * Code 128 (sets B/C with automatic switching, optional FNC1 for GS1-128),
 * EAN-13, UPC-A and EAN-8. Pure functions: rendering (SVG/print) lives in the
 * browser module and the label renderer. Verified in tests by decoding the
 * produced modules with ZXing; physical print/scan remains to be validated on
 * real hardware (see docs/HARDWARE_GUIDE.md).
 */
import { gs1CheckDigit, isValidGtin } from "./gtin.js";

const CODE128 = [
  "212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213",
  "221312", "231212", "112232", "122132", "122231", "113222", "123122", "123221", "223211", "221132",
  "221231", "213212", "223112", "312131", "311222", "321122", "321221", "312212", "322112", "322211",
  "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113", "132311", "211313",
  "231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331",
  "231131", "213113", "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111",
  "314111", "221411", "431111", "111224", "111422", "121124", "121421", "141122", "141221", "112214",
  "112412", "122114", "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111",
  "111242", "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141",
  "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311", "113141",
  "114131", "311141", "411131", "211412", "211214", "211232", "2331112",
];
const START_B = 104;
const START_C = 105;
const CODE_B = 100;
const CODE_C = 99;
const FNC1 = 102;
const STOP = 106;

export interface EncodedSymbol {
  /** "1" bar module, "0" space module, quiet zones excluded. */
  modules: string;
  /** Recommended quiet zone in modules on each side. */
  quietZone: { left: number; right: number };
  /** Human readable text to print under the bars. */
  text: string;
  symbology: "CODE_128" | "GS1_128" | "EAN_13" | "UPC_A" | "EAN_8";
  /** Symbol values (Code 128 only) — exposed for tests/debugging. */
  values?: number[];
}

function widthsToModules(widths: string): string {
  let out = "";
  for (let i = 0; i < widths.length; i++) out += (i % 2 === 0 ? "1" : "0").repeat(Number(widths[i]));
  return out;
}

function digitRun(s: string, i: number): number {
  let n = 0;
  while (i + n < s.length && s.charCodeAt(i + n) >= 48 && s.charCodeAt(i + n) <= 57) n++;
  return n;
}

/**
 * Code 128 encoder. Supports printable ASCII 32–126 (set B) and digit pairs
 * (set C). Use `gs1: true` with "(AI)value" human-readable input to produce a
 * GS1-128 symbol (FNC1 + element string).
 */
export function encodeCode128(input: string, options: { gs1?: boolean } = {}): EncodedSymbol {
  let data = input;
  let text = input;
  const fnc1Positions = new Set<number>();
  if (options.gs1) {
    const parts = [...input.matchAll(/\((\d{2,4})\)([^()]*)/g)];
    if (!parts.length || parts.map((p) => p[0]).join("") !== input) throw new Error("GS1-128 input must be in (AI)value form");
    data = "";
    parts.forEach((p, k) => {
      const variable = !["00", "01", "02", "11", "12", "13", "15", "16", "17", "20"].includes(p[1]!) && !/^3[1-6]\d\d$/.test(p[1]!);
      data += p[1]! + p[2]!;
      if (variable && k < parts.length - 1) fnc1Positions.add(data.length); // separator after variable field
    });
    text = input;
  }
  if (data.length === 0) throw new Error("Code 128 input is empty");
  for (const ch of data) {
    const c = ch.charCodeAt(0);
    if (c < 32 || c > 126) throw new Error("Code 128 encoder supports printable ASCII only");
  }
  const values: number[] = [];
  let set: "B" | "C";
  const lead = digitRun(data, 0);
  if (lead >= 4 || (lead === data.length && lead >= 2 && lead % 2 === 0)) {
    set = "C";
    values.push(START_C);
  } else {
    set = "B";
    values.push(START_B);
  }
  if (options.gs1) values.push(FNC1);
  let i = 0;
  while (i < data.length) {
    if (fnc1Positions.has(i) && i > 0) {
      values.push(FNC1);
      fnc1Positions.delete(i);
      continue;
    }
    const run = digitRun(data, i);
    if (set === "B") {
      const atEnd = i + run === data.length;
      if (run >= 6 || (atEnd && run >= 4)) {
        // switch to C; keep an odd leading digit in B
        if (run % 2 === 1) {
          values.push(data.charCodeAt(i) - 32);
          i++;
        }
        values.push(CODE_C);
        set = "C";
        continue;
      }
      values.push(data.charCodeAt(i) - 32);
      i++;
    } else {
      // stop a pair at a pending FNC1 boundary
      if (run >= 2 && !fnc1Positions.has(i + 1)) {
        values.push(Number(data.slice(i, i + 2)));
        i += 2;
      } else {
        values.push(CODE_B);
        set = "B";
      }
    }
  }
  let sum = values[0]!;
  for (let k = 1; k < values.length; k++) sum += values[k]! * k;
  values.push(sum % 103);
  values.push(STOP);
  const modules = values.map((v) => widthsToModules(CODE128[v]!)).join("");
  return { modules, quietZone: { left: 10, right: 10 }, text, symbology: options.gs1 ? "GS1_128" : "CODE_128", values };
}

const L = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
const G = ["0100111", "0110011", "0011011", "0100001", "0011101", "0111001", "0000101", "0010001", "0001001", "0010111"];
const R = ["1110010", "1100110", "1101100", "1000010", "1011100", "1001110", "1010000", "1000100", "1001000", "1110100"];
const PARITY = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];

/** EAN-13 from a validated 13-digit GTIN (or 12-digit body: check digit computed). */
export function encodeEan13(code: string): EncodedSymbol {
  const full = code.length === 12 ? `${code}${gs1CheckDigit(code)}` : code;
  if (full.length !== 13 || !isValidGtin(full)) throw new Error(`Invalid EAN-13 "${code}"`);
  const d = full.split("").map(Number);
  const parity = PARITY[d[0]!]!;
  let m = "101";
  for (let k = 1; k <= 6; k++) m += (parity[k - 1] === "L" ? L : G)[d[k]!]!;
  m += "01010";
  for (let k = 7; k <= 12; k++) m += R[d[k]!]!;
  m += "101";
  return { modules: m, quietZone: { left: 11, right: 7 }, text: full, symbology: "EAN_13" };
}

/** UPC-A is EAN-13 with number system digit 0. */
export function encodeUpcA(code: string): EncodedSymbol {
  const full = code.length === 11 ? `${code}${gs1CheckDigit(code)}` : code;
  if (full.length !== 12 || !isValidGtin(full)) throw new Error(`Invalid UPC-A "${code}"`);
  return { ...encodeEan13(`0${full}`), text: full, symbology: "UPC_A", quietZone: { left: 9, right: 9 } };
}

export function encodeEan8(code: string): EncodedSymbol {
  const full = code.length === 7 ? `${code}${gs1CheckDigit(code)}` : code;
  if (full.length !== 8 || !isValidGtin(full)) throw new Error(`Invalid EAN-8 "${code}"`);
  const d = full.split("").map(Number);
  let m = "101";
  for (let k = 0; k < 4; k++) m += L[d[k]!]!;
  m += "01010";
  for (let k = 4; k < 8; k++) m += R[d[k]!]!;
  m += "101";
  return { modules: m, quietZone: { left: 7, right: 7 }, text: full, symbology: "EAN_8" };
}

export interface SvgOptions {
  /** Width of one module in user units (mm when used by the label renderer). */
  moduleWidth?: number;
  height?: number;
  /** Include human readable text under bars. */
  showText?: boolean;
  fontSize?: number;
  unit?: "mm" | "px";
}

function escapeXml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
}

/** Renders an encoded symbol to a standalone SVG string (SSR-safe, no DOM). */
export function symbolToSvg(symbol: EncodedSymbol, opts: SvgOptions = {}): string {
  const mw = opts.moduleWidth ?? 0.33;
  const h = opts.height ?? 15;
  const fs = opts.fontSize ?? Math.max(2.2, mw * 8);
  const unit = opts.unit ?? "mm";
  const total = symbol.quietZone.left + symbol.modules.length + symbol.quietZone.right;
  const width = +(total * mw).toFixed(4);
  const textH = opts.showText === false ? 0 : fs * 1.3;
  const height = +(h + textH).toFixed(4);
  let rects = "";
  let i = 0;
  while (i < symbol.modules.length) {
    if (symbol.modules[i] === "1") {
      let j = i;
      while (j < symbol.modules.length && symbol.modules[j] === "1") j++;
      rects += `<rect x="${+((symbol.quietZone.left + i) * mw).toFixed(4)}" y="0" width="${+((j - i) * mw).toFixed(4)}" height="${h}"/>`;
      i = j;
    } else i++;
  }
  const text =
    opts.showText === false
      ? ""
      : `<text x="${width / 2}" y="${+(h + fs).toFixed(4)}" font-family="monospace" font-size="${fs}" text-anchor="middle">${escapeXml(symbol.text)}</text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}${unit}" height="${height}${unit}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(`${symbol.symbology} ${symbol.text}`)}"><rect width="100%" height="100%" fill="#fff"/><g fill="#000">${rects}</g>${text}</svg>`;
}
