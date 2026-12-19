/**
 * Shelf / product labels. Rendering is pure (SVG/HTML strings, SSR-safe);
 * printing goes through the OS print dialog (no silent printing, no driver).
 * Dimensions are in millimetres; print at 100 % scale ("actual size").
 */
import { encodeCode128, encodeEan13, encodeEan8, encodeUpcA, symbolToSvg, type EncodedSymbol } from "../domain/symbology.js";
import { isValidGtin } from "../domain/gtin.js";

export interface LabelTemplate {
  id: string;
  widthMm: number;
  heightMm: number;
  paddingMm?: number;
  /** Module (narrow bar) width: ≥0.25 mm for thermal 203 dpi, EAN nominal 0.33 mm. */
  moduleMm?: number;
  barHeightMm?: number;
  showPrice?: boolean;
  showSku?: boolean;
  nameLines?: number;
  fontMm?: number;
}

export const LABEL_TEMPLATES: Record<string, LabelTemplate> = {
  /** Thermal roll 50×30 mm (Zebra/Brother/Dymo-type, 203 dpi). */
  thermal50x30: { id: "thermal50x30", widthMm: 50, heightMm: 30, paddingMm: 1.5, moduleMm: 0.25, barHeightMm: 10, showPrice: true, showSku: true, nameLines: 2, fontMm: 2.6 },
  /** Shelf edge label 70×35 mm. */
  shelf70x35: { id: "shelf70x35", widthMm: 70, heightMm: 35, paddingMm: 2, moduleMm: 0.33, barHeightMm: 11, showPrice: true, showSku: true, nameLines: 2, fontMm: 3 },
  /** A4 sheet 3×8 (70×37 mm, e.g. common adhesive sheets). */
  a4_3x8: { id: "a4_3x8", widthMm: 70, heightMm: 37, paddingMm: 2, moduleMm: 0.3, barHeightMm: 11, showPrice: true, showSku: true, nameLines: 2, fontMm: 3 },
};

export interface LabelData {
  name: string;
  sku?: string;
  /** Code to print: GTIN printed as EAN-13/EAN-8/UPC-A, anything else as Code 128. */
  code: string;
  /** Pre-formatted price (from the pricing engine; never computed here). */
  price?: string;
  currency?: string;
  copies?: number;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Chooses the symbology: retail GTIN → EAN/UPC; internal codes → Code 128 (never a fake EAN). */
export function symbolForCode(code: string): EncodedSymbol {
  const c = code.trim();
  if (/^\d+$/.test(c) && isValidGtin(c)) {
    if (c.length === 13) return encodeEan13(c);
    if (c.length === 8) return encodeEan8(c);
    if (c.length === 12) return encodeUpcA(c);
    if (c.length === 14 && c.startsWith("0")) return encodeEan13(c.slice(1));
  }
  return encodeCode128(c);
}

export function renderLabelSvg(d: LabelData, t: LabelTemplate): string {
  const pad = t.paddingMm ?? 2;
  const font = t.fontMm ?? 3;
  const sym = symbolForCode(d.code);
  const modules = sym.quietZone.left + sym.modules.length + sym.quietZone.right;
  const avail = t.widthMm - 2 * pad;
  const mw = Math.min(t.moduleMm ?? 0.33, avail / modules);
  const barcode = symbolToSvg(sym, { moduleWidth: mw, height: t.barHeightMm ?? 10, fontSize: font * 0.8, unit: "mm" });
  const bw = modules * mw;
  const lines: string[] = [];
  const maxChars = Math.floor(avail / (font * 0.55));
  const words = d.name.split(/\s+/);
  let cur = "";
  for (const w of words) {
    if ((cur + " " + w).trim().length > maxChars && cur) {
      lines.push(cur);
      cur = w;
    } else cur = (cur + " " + w).trim();
  }
  if (cur) lines.push(cur);
  const nameLines = lines.slice(0, t.nameLines ?? 2);
  if (lines.length > nameLines.length) nameLines[nameLines.length - 1] = nameLines[nameLines.length - 1]!.slice(0, Math.max(0, maxChars - 1)) + "…";
  let y = pad + font;
  let body = "";
  for (const l of nameLines) {
    body += `<text x="${pad}" y="${y.toFixed(2)}" font-size="${font}" font-family="sans-serif">${esc(l)}</text>`;
    y += font * 1.15;
  }
  const meta = [t.showSku && d.sku ? d.sku : "", t.showPrice && d.price ? `${d.price}${d.currency ? ` ${d.currency}` : ""}` : ""];
  if (meta[0]) body += `<text x="${pad}" y="${y.toFixed(2)}" font-size="${font * 0.8}" font-family="monospace">${esc(meta[0])}</text>`;
  if (meta[1]) body += `<text x="${t.widthMm - pad}" y="${y.toFixed(2)}" font-size="${font * 1.3}" font-weight="bold" text-anchor="end" font-family="sans-serif">${esc(meta[1])}</text>`;
  const bx = (t.widthMm - bw) / 2;
  const by = t.heightMm - pad - (t.barHeightMm ?? 10) - font;
  const inner = barcode.replace(/^<svg [^>]*>/, "").replace(/<\/svg>$/, "");
  const vb = /viewBox="([^"]+)"/.exec(barcode)![1]!;
  const [, , vw, vh] = vb.split(" ").map(Number) as [number, number, number, number];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${t.widthMm}mm" height="${t.heightMm}mm" viewBox="0 0 ${t.widthMm} ${t.heightMm}"><rect width="100%" height="100%" fill="#fff"/>${body}<svg x="${bx.toFixed(3)}" y="${by.toFixed(3)}" width="${vw}" height="${vh}" viewBox="${vb}">${inner}</svg></svg>`;
}

/** Full printable HTML document: one label per page (roll) or a sheet grid (A4). */
export function renderLabelDocument(labels: LabelData[], t: LabelTemplate, layout: { sheet?: { columns: number; rows: number; marginMm?: number; gapMm?: number } } = {}): string {
  const all = labels.flatMap((l) => Array.from({ length: Math.max(1, Math.min(l.copies ?? 1, 500)) }, () => l));
  const items = all.map((l) => `<div class="label">${renderLabelSvg(l, t)}</div>`).join("");
  const sheet = layout.sheet;
  const css = sheet
    ? `@page{size:A4;margin:${sheet.marginMm ?? 10}mm}body{margin:0}.grid{display:grid;grid-template-columns:repeat(${sheet.columns},${t.widthMm}mm);grid-auto-rows:${t.heightMm}mm;gap:${sheet.gapMm ?? 0}mm}.label{overflow:hidden;break-inside:avoid}`
    : `@page{size:${t.widthMm}mm ${t.heightMm}mm;margin:0}body{margin:0}.label{width:${t.widthMm}mm;height:${t.heightMm}mm;overflow:hidden;page-break-after:always;break-after:page}`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Étiquettes</title><style>${css}svg{display:block}</style></head><body><div class="${sheet ? "grid" : "roll"}">${items}</div></body></html>`;
}

/**
 * Print through the browser/OS dialog using a hidden iframe. The user chooses
 * the printer and must keep scale at 100 %. Resolves after the dialog closes
 * (best effort: browsers don't report whether anything was printed).
 */
export class BrowserPrintAdapter {
  async print(html: string): Promise<{ dialogShown: boolean }> {
    if (typeof document === "undefined") throw new Error("BrowserPrintAdapter requires a browser");
    const iframe = document.createElement("iframe");
    iframe.setAttribute("aria-hidden", "true");
    iframe.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
    document.body.appendChild(iframe);
    try {
      const w = iframe.contentWindow;
      const doc = iframe.contentDocument;
      if (!w || !doc) return { dialogShown: false };
      doc.open();
      doc.write(html);
      doc.close();
      await new Promise((r) => setTimeout(r, 50));
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        w.addEventListener("afterprint", done, { once: true });
        w.focus();
        w.print();
        setTimeout(done, 60_000);
      });
      return { dialogShown: true };
    } finally {
      setTimeout(() => iframe.remove(), 1000);
    }
  }
}
