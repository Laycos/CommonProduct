import { BarcodeFormat, BinaryBitmap, DecodeHintType, HybridBinarizer, MultiFormatReader, RGBLuminanceSource } from "@zxing/library";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CameraScanner, HidScanner, LABEL_TEMPLATES, renderLabelDocument, renderLabelSvg, symbolForCode } from "../src/browser/index.js";
import type { ScanEvent } from "../src/index.js";
import { encodeCode128, encodeEan13, encodeEan8, encodeUpcA } from "../src/index.js";
import { decodeModules } from "./helpers/decode.js";
import { item, key, shop } from "./helpers/fixtures.js";

describe("symbology encoders (decoded by an independent decoder)", () => {
  it.each(["N4A-000123", "ABC", "12345678", "SKU-1234567890-X", "a1b2c3", "Hello World 42!"])("Code 128 %s", (v) => {
    expect(decodeModules(encodeCode128(v)).text).toBe(v);
  });
  it("EAN-13 / EAN-8 / UPC-A", () => {
    expect(decodeModules(encodeEan13("4006381333931")).text).toBe("4006381333931");
    expect(decodeModules(encodeEan8("96385074")).text).toBe("96385074");
    expect(decodeModules(encodeUpcA("036000291452")).text).toBe("036000291452");
  });
  it("GS1-128 with FNC1", () => {
    const r = decodeModules(encodeCode128("(01)09506000134352(10)ABC123(17)251231", { gs1: true }));
    expect(r.text.replace(/\u001d/g, "")).toBe("010950600013435210ABC12317251231");
  });
  it("labels never print a fake EAN for internal codes", () => {
    expect(symbolForCode("N4A-AB12CD34").symbology).toBe("CODE_128");
    expect(symbolForCode("4006381333931").symbology).toBe("EAN_13");
    expect(symbolForCode("4006381333932").symbology).toBe("CODE_128");
  });
  it("label text is escaped", () => {
    const svg = renderLabelSvg({ name: `<script>alert(1)</script> & "x"`, code: "ABC-1" }, LABEL_TEMPLATES.thermal50x30!);
    expect(svg).not.toContain("<script>");
    expect(svg).toContain("&lt;script&gt;");
  });
});

describe("label → rendered in a real browser engine → decoded → resolves to the same SKU", () => {
  // Software rescan of the rendered label (Chromium rasterizes the SVG at 12 px/mm).
  // This does NOT replace printing on a physical printer and scanning with hardware.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Browser = { newPage(): Promise<any>; close(): Promise<void> };
  let browser: Browser | null = null;
  beforeAll(async () => {
    try {
      // Playwright is optional (not a dependency); resolved from the environment when present.
      const pw = createRequire(import.meta.url)("playwright") as { chromium: { launch(): Promise<Browser> } };
      browser = await pw.chromium.launch();
    } catch {
      browser = null;
    }
  }, 60_000);
  afterAll(async () => browser?.close());

  async function rasterize(svg: string, wMm: number, hMm: number) {
    const page = await browser!.newPage();
    const pxPerMm = 12;
    const data: number[] = await page.evaluate(
      async ({ svg, w, h }: { svg: string; w: number; h: number }) => {
        const img = new Image();
        img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg.replace(/width="[^"]+mm" height="[^"]+mm"/, `width="${w}" height="${h}"`));
        await img.decode();
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        const ctx = c.getContext("2d")!;
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        return Array.from(ctx.getImageData(0, 0, w, h).data) as number[];
      },
      { svg, w: Math.round(wMm * pxPerMm), h: Math.round(hMm * pxPerMm) },
    );
    await page.close();
    const w = Math.round(wMm * pxPerMm);
    const h = Math.round(hMm * pxPerMm);
    const lum = new Uint8ClampedArray(w * h);
    for (let i = 0; i < w * h; i++) lum[i] = (data[i * 4]! + data[i * 4 + 1]! + data[i * 4 + 2]!) / 3;
    const reader = new MultiFormatReader();
    const hints = new Map();
    hints.set(DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.CODE_128, BarcodeFormat.EAN_13, BarcodeFormat.EAN_8]);
    hints.set(DecodeHintType.TRY_HARDER, true);
    reader.setHints(hints);
    return reader.decode(new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(lum, w, h)))).getText();
  }

  it("EAN-13 and internal Code 128 labels", async (ctx) => {
    if (!browser) return ctx.skip();
    const s = await shop();
    const a = await item(s, { sku: "OIL-5W30", name: "Huile moteur 5W30 bidon 5 litres", price: "39.90", ean: "4006381333931" });
    const b = await item(s, { sku: "VRAC-1", name: "Vis inox lot", price: "0.15" });
    const internal = await s.cp.barcode.generateInternalCode(b.variant.id, { idempotencyKey: key() });
    for (const [v, code, tpl] of [
      [a.variant, "4006381333931", "thermal50x30"],
      [b.variant, internal.canonical, "shelf70x35"],
    ] as const) {
      const t = LABEL_TEMPLATES[tpl]!;
      const svg = renderLabelSvg({ name: "Produit", sku: v.sku, code, price: "1.00", currency: "EUR" }, t);
      const decoded = await rasterize(svg, t.widthMm, t.heightMm);
      const r = await s.cp.barcode.resolve({ code: decoded, purpose: "SALE" });
      expect(r.status).toBe("RESOLVED");
      expect(r.match?.variantId).toBe(v.id);
    }
    const doc = renderLabelDocument([{ name: "X", code: "4006381333931", copies: 3 }], LABEL_TEMPLATES.thermal50x30!);
    expect(doc.match(/class="label"/g)?.length).toBe(3);
    expect(doc).toContain("@page{size:50mm 30mm");
  }, 60_000);
});

describe("HID keyboard-wedge scanner", () => {
  const key = (k: string, target: unknown = null) => ({ key: k, target, preventDefault() {} });

  it("field mode: two real scans of the same SKU are two events (two units)", () => {
    const events: ScanEvent[] = [];
    const listeners: Array<(e: ReturnType<typeof key>) => void> = [];
    const input = { value: "", addEventListener: (_: string, l: (e: ReturnType<typeof key>) => void) => listeners.push(l), removeEventListener: () => undefined };
    const sc = new HidScanner({ onScan: (e) => events.push(e) });
    sc.attachToField(input);
    for (let i = 0; i < 2; i++) {
      input.value = "4006381333931";
      let prevented = false;
      listeners[0]!({ key: "Enter", target: null, preventDefault: () => (prevented = true) });
      expect(prevented).toBe(true);
    }
    expect(events.length).toBe(2);
    expect(events[0]!.raw).toBe(events[1]!.raw);
    expect(events[0]!.seq).not.toBe(events[1]!.seq);
    expect(events[0]!.symbology).toBe("EAN_13");
  });

  it("global mode: fast keystrokes are a scan; human typing and editable fields are ignored", () => {
    let t = 0;
    const events: ScanEvent[] = [];
    const rejects: string[] = [];
    const sc = new HidScanner({ mode: "global", now: () => t, onScan: (e) => events.push(e), onReject: (r) => rejects.push(r) });
    const type = (s: string, gap: number, target: unknown = null) => {
      for (const ch of s) {
        t += gap;
        sc.onKey(key(ch, target));
      }
      t += gap;
      sc.onKey(key("Enter", target));
    };
    type("96385074", 5);
    expect(events.map((e) => e.raw)).toEqual(["96385074"]);
    type("hello", 200); // a human typing
    expect(events.length).toBe(1);
    type("12345678", 5, { tagName: "INPUT" }); // typing in a normal form field
    expect(events.length).toBe(1);
    type("12345678", 5, { tagName: "INPUT", dataset: { scanTarget: "" } }); // designated scan field
    expect(events.length).toBe(2);
    // GS1 group separator mapped from a configurable key
    const gs: ScanEvent[] = [];
    const s2 = new HidScanner({ mode: "global", now: () => t, groupSeparatorKey: "F8", onScan: (e) => gs.push(e) });
    for (const k of ["0", "1", "0", "9", "5", "0", "6", "0", "0", "0", "1", "3", "4", "3", "5", "2", "1", "0", "A", "B", "F8", "1", "7", "2", "5", "1", "2", "3", "1", "Enter"]) {
      t += 3;
      s2.onKey(key(k));
    }
    expect(gs[0]!.raw).toBe("01095060001343521" + "0AB\u001d17251231");
  });

  it("scans resolved in a POS loop add one unit per scan", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "BOUGIE", ean: "4006381333931", price: "6.50", stock: "10" });
    const cart = new Map<string, number>();
    const sc = new HidScanner({ onScan: () => undefined });
    void sc;
    for (const raw of ["4006381333931", "4006381333931"]) {
      const m = await s.cp.barcode.resolveOrThrow({ code: raw, purpose: "SALE" });
      cart.set(m.variantId, (cart.get(m.variantId) ?? 0) + 1);
    }
    expect(cart.get(variant.id)).toBe(2);
  });
});

describe("camera scanner (fake media + detector)", () => {
  function env(codes: Array<string | null>) {
    const stopped: string[] = [];
    let i = 0;
    const g = globalThis as unknown as Record<string, unknown>;
    g.isSecureContext = true;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop: () => stopped.push("video") }] }) } },
    });
    g.BarcodeDetector = class {
      static async getSupportedFormats() {
        return ["ean_13", "code_128"];
      }
      async detect() {
        const c = codes[Math.min(i++, codes.length - 1)];
        return c ? [{ rawValue: c, format: "ean_13" }] : [];
      }
    };
    const video = { srcObject: null as unknown, readyState: 4, muted: false, setAttribute() {}, play: async () => undefined };
    return { stopped, video: video as unknown as HTMLVideoElement, cleanup: () => { delete g.BarcodeDetector; delete g.isSecureContext; } };
  }

  it("does not repeat a code held in view, re-arms after it leaves, and releases the camera on stop", async () => {
    const e = env(["4006381333931", "4006381333931", "4006381333931", null, "4006381333931", null]);
    const events: ScanEvent[] = [];
    const cam = new CameraScanner({ video: e.video, onScan: (x) => events.push(x), intervalMs: 1, rearmMs: 0 });
    await cam.start();
    await new Promise((r) => setTimeout(r, 60));
    cam.stop();
    expect(events.length).toBe(2);
    expect(events[0]!.source).toBe("camera");
    expect(events[0]!.symbology).toBe("EAN_13");
    expect(e.stopped).toEqual(["video"]);
    expect(cam.active).toBe(false);
    const n = events.length;
    await new Promise((r) => setTimeout(r, 20));
    expect(events.length).toBe(n); // flow stopped
    e.cleanup();
  });

  it("refuses to start outside a secure context", async () => {
    const e = env(["x"]);
    (globalThis as unknown as Record<string, unknown>).isSecureContext = false;
    const cam = new CameraScanner({ video: e.video, onScan: () => undefined });
    await expect(cam.start()).rejects.toMatchObject({ code: "INSECURE_CONTEXT" });
    e.cleanup();
  });
});
