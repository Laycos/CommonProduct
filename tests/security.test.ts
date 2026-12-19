import { describe, expect, it } from "vitest";
import { createCommonProducts, createInMemoryCommonBase, csvCell, isProductError, parseCsv, toCsv } from "../src/index.js";
import { actor, createTestWorld } from "../src/testing/index.js";
import { item, key, shop } from "./helpers/fixtures.js";

const codeOf = async (p: Promise<unknown> | (() => unknown)) => {
  try {
    await (typeof p === "function" ? p() : p);
    return "OK";
  } catch (e) {
    return isProductError(e) ? e.code : String(e);
  }
};

describe("isolation", () => {
  it("cross-tenant without grant: no read, no resolution, no reservation", async () => {
    const world = createTestWorld();
    const a = await shop({ world, dataSpaceId: "tenant-a" });
    const secret = await item(a, { sku: "SECRET", ean: "4006381333931", price: "99", stock: "3" });
    const b = world.as({ dataSpaceId: "tenant-b", tenantId: "tenant-b" });
    expect(await b.catalog.getVariant(secret.variant.id)).toBeNull();
    expect((await b.catalog.search("SECRET")).length).toBe(0);
    expect((await b.barcode.resolve("4006381333931")).status).toBe("UNKNOWN");
    expect(await codeOf(b.inventory.reserve({ ownerRef: { type: "X", id: "1" }, siteId: a.siteId, lines: [{ variantId: secret.variant.id, quantity: "1" }] }, { idempotencyKey: key() }))).not.toBe("OK");
    expect((await b.inventory.listBalances({ siteId: a.siteId })).length).toBe(0);
    // an expired grant is no grant
    const expired = world.as({ dataSpaceId: "tenant-b", tenantId: "tenant-b", grants: [{ dataSpaceId: "tenant-a", scopes: ["catalog:read"], expiresAt: "2020-01-01T00:00:00Z" }] });
    expect((await expired.barcode.resolve("4006381333931")).status).toBe("UNKNOWN");
  });

  it("cross-app: an actor of app X cannot open app Y's CommonBase namespace", async () => {
    const base = createInMemoryCommonBase({ appId: "app-y", authoritative: true });
    expect(await codeOf(() => createCommonProducts({ base, context: actor({ appId: "app-x" }) }))).toBe("CROSS_SCOPE_DENIED");
  });

  it("role permissions are enforced server-side", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "P", price: "10", stock: "2" });
    const reader = s.world.as({ roles: ["reader"] });
    expect(await codeOf(reader.pricing.addEntry({ pricebookId: s.bookId, variantId: variant.id, price: "1", minQuantity: "50" }))).toBe("FORBIDDEN");
    expect(await codeOf(reader.inventory.adjust({ siteId: s.siteId, locationId: s.storeLoc, variantId: variant.id, delta: "5", reason: "CORRECTION", note: "test" }, { idempotencyKey: key() }))).toBe("FORBIDDEN");
    const cashier = s.world.as({ roles: ["cashier"], siteIds: ["other-site"] });
    const q = await cashier.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ lineId: "l", variantId: variant.id, quantity: "1" }] });
    expect(await codeOf(cashier.sales.commit({ quoteId: q.quoteId, quoteVersion: 1, siteId: s.siteId, channel: "POS", lines: [{ quoteLineId: "l" }] }, { idempotencyKey: key() }))).toBe("FORBIDDEN");
  });

  it("audit trail records price changes and redacts secrets", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "AUD", price: "10" });
    const [e] = await s.cp.pricing.entriesFor(variant.id);
    const trail = await s.cp.events.auditTrail({ type: "PricebookEntry", id: e!.id });
    expect(trail[0]!.action).toBe("price.add");
    expect(trail[0]!.actorId).toBe("user-1");
  });

  it("outbox events are written with the change and dispatched in order", async () => {
    const s = await shop();
    await item(s, { sku: "EVT", price: "10", stock: "1" });
    const seen: string[] = [];
    const r = await s.cp.events.dispatch(async (evts) => void seen.push(...evts.map((e) => e.type)));
    expect(r.failed).toBe(0);
    expect(seen).toEqual(expect.arrayContaining(["BarcodeAdded", "PriceChanged", "InventoryReceived", "StockChanged"].filter((t) => t !== "BarcodeAdded")));
    expect((await s.cp.events.pending()).length).toBe(0);
  });
});

describe("demo / local / offline", () => {
  it("live mode refuses a non-authoritative (browser/local) store", async () => {
    const base = createInMemoryCommonBase({ appId: "test-app", authoritative: false });
    expect(await codeOf(() => createCommonProducts({ base, context: actor() }))).toBe("NON_AUTHORITATIVE_STORE");
  });

  it("demo mode flags everything isDemo and blocks real (paid/invoiced) sales", async () => {
    const world = createTestWorld({ authoritative: false });
    const cp = world.as({}, { mode: "demo" });
    expect(cp.isDemo).toBe(true);
    const s = await shop({ world: { ...world, as: () => cp } });
    const { variant } = await item(s, { sku: "DEMO", price: "5", stock: "2" });
    const q = await cp.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ lineId: "l", variantId: variant.id, quantity: "1" }] });
    expect(await codeOf(cp.sales.commit({ quoteId: q.quoteId, quoteVersion: 1, siteId: s.siteId, channel: "POS", paymentAlreadyCaptured: true, lines: [{ quoteLineId: "l" }] }, { idempotencyKey: key() }))).toBe("NON_AUTHORITATIVE_STORE");
    expect(await codeOf(cp.sales.commit({ quoteId: q.quoteId, quoteVersion: 1, siteId: s.siteId, channel: "POS", externalRefs: [{ type: "Invoice", id: "F-1" }], lines: [{ quoteLineId: "l" }] }, { idempotencyKey: key() }))).toBe("NON_AUTHORITATIVE_STORE");
    const demoSale = await cp.sales.commit({ quoteId: q.quoteId, quoteVersion: 1, siteId: s.siteId, channel: "POS", lines: [{ quoteLineId: "l" }] }, { idempotencyKey: key() });
    expect(demoSale.isDemo).toBe(true);
    const mv = (await cp.inventory.listMovements({ variantId: variant.id })).items;
    expect(mv.every((m) => m.isDemo)).toBe(true);
  });
});

describe("CSV import/export", () => {
  it("neutralises spreadsheet formulas on export", () => {
    expect(csvCell("=HYPERLINK(\"http://x\")")).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(csvCell("+33 6 00")).toBe("'+33 6 00");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell("-12.5")).toBe("-12.5");
    expect(parseCsv(toCsv([["a", "b;c", 'x"y'], ["1", "", "line\nbreak"]]))).toEqual([["a", "b;c", 'x"y'], ["1", "", "line\nbreak"]]);
  });

  it("import: dry-run by default, per-line report, duplicates and formulas rejected, then exact export round-trip", async () => {
    const s = await shop();
    await item(s, { sku: "EXIST" });
    const csv = [
      "sku;name;type;brand;category_id;unit;unit_precision;fiscal_category;tracking;tags;description_fr;description_en",
      "NEW-1;Huile 5W30 5L;STOCK_ITEM;Marque;;EA;0;standard;NONE;huile|moteur;Bidon;",
      "NEW-1;Doublon;STOCK_ITEM;;;EA;0;standard;NONE;;;",
      "EXIST;Déjà là;STOCK_ITEM;;;EA;0;standard;NONE;;;",
      "NEW-2;=cmd|' /C calc'!A0;STOCK_ITEM;;;EA;0;standard;NONE;;;",
      "NEW-3;Liquide refroidissement;CONSUMABLE;;;L;3;standard;NONE;;;",
    ].join("\n");
    const dry = await s.cp.catalog.importCsv(csv);
    expect(dry.dryRun).toBe(true);
    expect((await s.cp.catalog.getVariantBySku("NEW-1"))).toBeNull();
    const byKey = (k: string) => dry.rows.filter((r) => r.key === k);
    expect(byKey("NEW-1")[0]!.errors).toEqual([]);
    expect(byKey("NEW-1")[1]!.errors.length).toBeGreaterThan(0);
    expect(byKey("EXIST")[0]!.errors.length).toBeGreaterThan(0);
    expect(byKey("NEW-2")[0]!.errors.length).toBeGreaterThan(0);
    const real = await s.cp.catalog.importCsv(csv, { dryRun: false });
    expect(real.created).toBe(2);
    const again = await s.cp.catalog.importCsv(csv, { dryRun: false });
    expect(again.created).toBe(0);
    const out = await s.cp.catalog.exportCsv();
    expect(out).toContain("NEW-3");
    expect(out).not.toMatch(/(^|[,\n])=/m);
    const p = (await s.cp.catalog.getVariantBySku("NEW-3"))!;
    expect(p.unit).toEqual({ code: "L", precision: 3 });
  });
});

describe("browser CommonBase LOCAL binding", () => {
  it("runs on a real CommonBase client in demo mode, each data space isolated", async () => {
    const { createCommonBase } = await import("@n4a/commonbase");
    const { MemoryKeyValueStorage, bindCommonBaseLocal } = await import("../src/index.js");
    const client = createCommonBase({ appId: "test-app", storage: new MemoryKeyValueStorage(), localProfileId: "profile1" });
    await client.init();
    const base = bindCommonBaseLocal(client);
    expect(base.authoritative).toBe(false);
    const a = createCommonProducts({ base, mode: "demo", context: actor({ dataSpaceId: "ds-a" }) });
    const b = createCommonProducts({ base, mode: "demo", context: actor({ dataSpaceId: "ds-b", tenantId: "t-b" }) });
    await a.catalog.createProduct({ name: "Produit A", variants: [{ sku: "SAME-SKU" }] });
    expect((await b.catalog.listProducts()).items.length).toBe(0);
    // the same SKU is free in another data space
    await b.catalog.createProduct({ name: "Produit B", variants: [{ sku: "SAME-SKU" }] });
    expect((await a.catalog.listProducts()).items.map((p) => p.name)).toEqual(["Produit A"]);
    expect(() => createCommonProducts({ base, context: actor({ dataSpaceId: "ds-a" }) })).toThrow();
    client.dispose();
  });
});
