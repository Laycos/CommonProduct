import { describe, expect, it } from "vitest";
import { classifyCode, formatQty, isRestrictedCirculation, isValidGtin, parseQty, parseScaled, toGtin14, upcEToUpcA } from "../src/index.js";
import { isProductError } from "../src/index.js";

describe("GTIN", () => {
  it("check digits and normalisation", () => {
    expect(isValidGtin("4006381333931")).toBe(true);
    expect(isValidGtin("4006381333932")).toBe(false);
    expect(isValidGtin("96385074")).toBe(true);
    expect(toGtin14("036000291452")).toBe("00036000291452");
    expect(upcEToUpcA("04252614")).toBe("042100005264");
    expect(isRestrictedCirculation("02012345678909")).toBe(true);
    expect(isRestrictedCirculation("04006381333931")).toBe(false);
  });
  it("classification strips AIM prefixes and control chars, never follows URLs", () => {
    const c = classifyCode("]E04006381333931\r\n");
    expect(c.scheme).toBe("GTIN");
    expect(c.canonical).toBe("04006381333931");
    expect(c.symbology).toBe("EAN_13");
    expect(classifyCode("https://id.gs1.org/01/09506000134352/10/ABC").scheme).toBe("GS1_DIGITAL_LINK");
    expect(classifyCode("https://example.com/x").scheme).toBe("URL");
  });
});

describe("exact decimals", () => {
  it("never accepts more precision than allowed", () => {
    expect(parseScaled("1.235", 3)).toBe(1235n);
    expect(() => parseScaled("1.2345", 3)).toThrow();
    try {
      parseScaled("0.105", 2);
    } catch (e) {
      expect(isProductError(e) && e.code).toBe("PRECISION_EXCEEDED");
    }
    expect(formatQty(parseQty("0.1") + parseQty("0.2"))).toBe("0.3");
    expect(() => parseQty("1.5", 0)).toThrow();
  });
});
