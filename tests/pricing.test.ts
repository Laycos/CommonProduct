import { describe, expect, it } from "vitest";
import { isProductError, type TaxPolicy } from "../src/index.js";
import { createTestWorld } from "../src/testing/index.js";
import { item, key, shop } from "./helpers/fixtures.js";

const codeOf = async (p: Promise<unknown>) => p.then(() => "OK", (e: unknown) => (isProductError(e) ? e.code : String(e)));
const vat: TaxPolicy = { version: "test-1", rateFor: ({ fiscalCategory }) => (fiscalCategory === "reduced" ? "7" : fiscalCategory === "zero" ? "0" : "19") };

describe("pricebooks", () => {
  it("dates: an entry only applies inside its window", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "P", price: "10.00" });
    const promo = await s.cp.pricing.createPricebook({ name: "Soldes", currency: "EUR", priority: 50, validFrom: "2026-01-20T00:00:00Z", validTo: "2026-01-31T23:59:59Z" });
    await s.cp.pricing.addEntry({ pricebookId: promo.id, variantId: variant.id, price: "7.50" });
    const q = () => s.cp.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ lineId: "a", variantId: variant.id, quantity: "1" }] });
    expect((await q()).lines[0]!.unitPrice).toBe("10.00");
    s.world.clock.set("2026-01-25T10:00:00Z");
    expect((await q()).lines[0]!.unitPrice).toBe("7.50");
    s.world.clock.set("2026-02-01T00:00:01Z");
    expect((await q()).lines[0]!.unitPrice).toBe("10.00");
  });

  it("priorities: highest eligible book wins; equal priority on the same item is ambiguous", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "P", price: "10.00" });
    const b1 = await s.cp.pricing.createPricebook({ name: "Pro", currency: "EUR", priority: 200, channels: ["POS"] });
    await s.cp.pricing.addEntry({ pricebookId: b1.id, variantId: variant.id, price: "9.00" });
    const web = await s.cp.pricing.createPricebook({ name: "Web", currency: "EUR", priority: 300, channels: ["WEB"] });
    await s.cp.pricing.addEntry({ pricebookId: web.id, variantId: variant.id, price: "8.00" });
    const pos = await s.cp.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ variantId: variant.id, quantity: "1" }] });
    expect(pos.lines[0]!.unitPrice).toBe("9.00");
    const w = await s.cp.pricing.quote({ currency: "EUR", channel: "WEB", lines: [{ variantId: variant.id, quantity: "1" }] });
    expect(w.lines[0]!.unitPrice).toBe("8.00");
    const b2 = await s.cp.pricing.createPricebook({ name: "Pro bis", currency: "EUR", priority: 200, channels: ["POS"] });
    await s.cp.pricing.addEntry({ pricebookId: b2.id, variantId: variant.id, price: "8.50" });
    expect(await codeOf(s.cp.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ variantId: variant.id, quantity: "1" }] }))).toBe("PRICEBOOK_AMBIGUOUS");
    // an explicitly requested book the context isn't eligible for is refused
    expect(await codeOf(s.cp.pricing.quote({ pricebookId: web.id, currency: "EUR", channel: "POS", lines: [{ variantId: variant.id, quantity: "1" }] }))).toBe("PRICEBOOK_NOT_ELIGIBLE");
  });

  it("quantity tiers and overlapping entries", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "P", price: "10.00" });
    await s.cp.pricing.addEntry({ pricebookId: s.bookId, variantId: variant.id, price: "9.00", minQuantity: "10" });
    expect(await codeOf(s.cp.pricing.addEntry({ pricebookId: s.bookId, variantId: variant.id, price: "8.00", minQuantity: "10" }))).toBe("PRICEBOOK_OVERLAP");
    const q = await s.cp.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ lineId: "a", variantId: variant.id, quantity: "9" }, { lineId: "b", variantId: variant.id, quantity: "12" }] });
    expect(q.lines.map((l) => l.unitPrice)).toEqual(["10.00", "9.00"]);
    expect(q.totals.gross).toBe("198.00");
  });

  it("expired quote is revalidated; a changed price is reported, never silently applied", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "P", price: "10.00" });
    const q = await s.cp.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ variantId: variant.id, quantity: "1" }] });
    s.world.clock.advanceSeconds(3600);
    const same = await s.cp.pricing.revalidate(q.quoteId, q.quoteVersion);
    expect(same.revalidated).toBe(true);

    const [entry] = await s.cp.pricing.entriesFor(variant.id);
    await s.cp.pricing.endEntry(entry!.id);
    s.world.clock.advanceSeconds(1);
    await s.cp.pricing.addEntry({ pricebookId: s.bookId, variantId: variant.id, price: "11.00" });
    const e = await s.cp.pricing.revalidate(q.quoteId, q.quoteVersion).catch((x: unknown) => x);
    expect(isProductError(e) && e.code).toBe("PRICE_EXPIRED");
    const v2 = await s.cp.pricing.getQuote(q.quoteId, 2);
    expect(v2?.totals.gross).toBe("11.00");
    // committing against the stale version is refused
    expect(await codeOf(s.cp.sales.commit({ quoteId: q.quoteId, quoteVersion: 1, siteId: s.siteId, channel: "POS", lines: [{ quoteLineId: q.lines[0]!.lineId }] }, { idempotencyKey: key() }))).toBe("QUOTE_DIVERGED");
  });

  it("discounts above the authorised cap are refused for a cashier", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "P", price: "100.00" });
    const cashier = s.world.as({ roles: ["cashier"] });
    const ok = await cashier.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ variantId: variant.id, quantity: "1", discount: { kind: "PERCENT", value: "10" } }] });
    expect(ok.totals.gross).toBe("90.00");
    expect(await codeOf(cashier.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ variantId: variant.id, quantity: "1", discount: { kind: "PERCENT", value: "25" } }] }))).toBe("DISCOUNT_NOT_AUTHORIZED");
  });
});

describe("exact amounts", () => {
  it("TND with 3 decimals, inclusive tax split", async () => {
    const world = createTestWorld();
    const s = await shop({ world, currency: "TND" });
    const cp = world.as({}, { taxPolicy: vat });
    const { variant } = await item({ ...s, cp }, { sku: "T", price: "1.235" });
    const [entry] = await cp.pricing.entriesFor(variant.id);
    expect(entry!.price).toBe("1.235");
    const q = await cp.pricing.quote({ currency: "TND", channel: "POS", lines: [{ variantId: variant.id, quantity: "3" }] });
    expect(q.lines[0]!.gross).toBe("3.705");
    // 3.705 / 1.19 = 3.11344… → 3.113 ; tax = 3.705 − 3.113
    expect(q.lines[0]!.net).toBe("3.113");
    expect(q.lines[0]!.tax).toBe("0.592");
    expect(q.totals).toMatchObject({ gross: "3.705", net: "3.113", tax: "0.592" });
    // more precision than the currency allows is refused, never rounded silently
    expect(await codeOf(cp.pricing.addEntry({ pricebookId: s.bookId, variantId: variant.id, price: "1.2345", minQuantity: "5" }))).toBe("PRECISION_EXCEEDED");
  });

  it("EUR with 2 decimals: 0.10 × 3 = 0.30 (no float drift), inclusive tax split exact", async () => {
    const world = createTestWorld();
    const s = await shop({ world });
    const cp = world.as({}, { taxPolicy: vat });
    const { variant } = await item({ ...s, cp }, { sku: "E", price: "0.10" });
    const q = await cp.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ variantId: variant.id, quantity: "3" }] });
    expect(q.totals.gross).toBe("0.30");
    expect((BigInt(q.totals.net.replace(".", "")) + BigInt(q.totals.tax.replace(".", ""))).toString()).toBe("30");
    expect(await codeOf(cp.pricing.addEntry({ pricebookId: s.bookId, variantId: variant.id, price: "0.105", minQuantity: "2" }))).toBe("PRECISION_EXCEEDED");
    expect(await codeOf(cp.pricing.quote({ currency: "TND", channel: "POS", lines: [{ variantId: variant.id, quantity: "1" }] }))).not.toBe("OK");
  });
});
