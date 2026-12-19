import { describe, expect, it } from "vitest";
import { isProductError } from "../src/index.js";
import { item, key, shop, type Shop } from "./helpers/fixtures.js";

const codeOf = async (p: Promise<unknown>) => p.then(() => "OK", (e: unknown) => (isProductError(e) ? e.code : String(e)));
const onHand = async (s: Shop, variantId: string, locationId = s.storeLoc) =>
  (await s.cp.inventory.listBalances({ siteId: s.siteId, variantId })).filter((b) => b.locationId === locationId).reduce((a, b) => a + Number(b.onHand), 0);
const movements = async (s: Shop, variantId: string) => (await s.cp.inventory.listMovements({ variantId, limit: 500 })).items;

describe("reception", () => {
  it("is idempotent: the same receipt replayed creates one journal entry", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "R" });
    const k = key("rcv");
    const input = { siteId: s.siteId, locationId: s.storeLoc, receiptRef: "BL-1", lines: [{ variantId: variant.id, quantity: "4", unitCost: "2.50" }] };
    const r1 = await s.cp.inventory.receive(input, { idempotencyKey: k });
    const r2 = await s.cp.inventory.receive(input, { idempotencyKey: k });
    expect(r2.id).toBe(r1.id);
    expect(await onHand(s, variant.id)).toBe(4);
    expect((await movements(s, variant.id)).length).toBe(1);
    // same key, different content → refused
    expect(await codeOf(s.cp.inventory.receive({ ...input, lines: [{ variantId: variant.id, quantity: "5" }] }, { idempotencyKey: k }))).toBe("IDEMPOTENCY_KEY_REUSED");
    // a key is mandatory for stock-changing commands
    expect(await codeOf(s.cp.inventory.receive(input))).toBe("INVALID_ARGUMENT");
  });

  it("partial receipts against a purchase order are exact; over-receipt refused", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "PO" });
    const po = await s.cp.procurement.createPurchaseOrder({ siteId: s.siteId, supplierId: "sup1", currency: "EUR", lines: [{ variantId: variant.id, quantity: "10", unitCost: "3" }] });
    await s.cp.procurement.approve(po.id);
    const lineId = po.lines[0]!.lineId;
    await s.cp.inventory.receive({ siteId: s.siteId, locationId: s.storeLoc, receiptRef: "BL-A", purchaseOrderId: po.id, lines: [{ variantId: variant.id, quantity: "6", purchaseOrderLineId: lineId, unitCost: "3" }] }, { idempotencyKey: key() });
    let cur = await s.cp.procurement.get(po.id);
    expect(cur?.state).toBe("PARTIAL");
    expect(await codeOf(s.cp.inventory.receive({ siteId: s.siteId, locationId: s.storeLoc, receiptRef: "BL-B", purchaseOrderId: po.id, lines: [{ variantId: variant.id, quantity: "5", purchaseOrderLineId: lineId }] }, { idempotencyKey: key() }))).toBe("OVER_RECEIPT_NOT_ALLOWED");
    await s.cp.inventory.receive({ siteId: s.siteId, locationId: s.storeLoc, receiptRef: "BL-C", purchaseOrderId: po.id, lines: [{ variantId: variant.id, quantity: "4", purchaseOrderLineId: lineId, unitCost: "3" }] }, { idempotencyKey: key() });
    cur = await s.cp.procurement.get(po.id);
    expect(cur?.state).toBe("RECEIVED");
    expect(await onHand(s, variant.id)).toBe(10);
    expect((await movements(s, variant.id)).length).toBe(2);
  });

  it("dry-run reports without writing; lots and serials are enforced", async () => {
    const s = await shop();
    const lot = await item(s, { sku: "LOT", tracking: "LOT" });
    const ser = await item(s, { sku: "SER", tracking: "SERIAL" });
    const dry = await s.cp.inventory.receive({ siteId: s.siteId, locationId: s.storeLoc, receiptRef: "D", lines: [{ variantId: lot.variant.id, quantity: "2", lot: { lotCode: "L1" } }] }, { dryRun: true });
    expect(dry.lines.length).toBe(1);
    expect(await onHand(s, lot.variant.id)).toBe(0);
    expect(await codeOf(s.cp.inventory.receive({ siteId: s.siteId, locationId: s.storeLoc, receiptRef: "X", lines: [{ variantId: lot.variant.id, quantity: "2" }] }, { idempotencyKey: key() }))).toBe("LOT_REQUIRED");
    expect(await codeOf(s.cp.inventory.receive({ siteId: s.siteId, locationId: s.storeLoc, receiptRef: "Y", lines: [{ variantId: ser.variant.id, quantity: "2", serials: ["S1"] }] }, { idempotencyKey: key() }))).toBe("INVALID_ARGUMENT");
    await s.cp.inventory.receive({ siteId: s.siteId, locationId: s.storeLoc, receiptRef: "Z", lines: [{ variantId: ser.variant.id, quantity: "2", serials: ["S1", "S2"] }] }, { idempotencyKey: key() });
    expect(await codeOf(s.cp.inventory.receive({ siteId: s.siteId, locationId: s.storeLoc, receiptRef: "Z2", lines: [{ variantId: ser.variant.id, quantity: "1", serials: ["S1"] }] }, { idempotencyKey: key() }))).toBe("SERIAL_CONFLICT");
  });

  it("weighted average cost; missing cost is never treated as zero", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "C", stock: "2", cost: "10" });
    await s.cp.inventory.receive({ siteId: s.siteId, locationId: s.storeLoc, receiptRef: "C2", lines: [{ variantId: variant.id, quantity: "2", unitCost: "20" }] }, { idempotencyKey: key() });
    const val = await s.cp.analytics.valuation(s.siteId);
    expect(val.value).toBe("60.00");
    const other = await item(s, { sku: "NOCOST", stock: "3" });
    const val2 = await s.cp.analytics.valuation(s.siteId);
    expect(val2.unvaluedQuantity).toBe("3");
    expect(val2.value).toBe("60.00");
    void other;
  });
});

describe("services and bundles", () => {
  it("a service never moves stock", async () => {
    const s = await shop();
    const svc = await item(s, { sku: "MO-1H", type: "SERVICE", price: "60" });
    const q = await s.cp.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ lineId: "s", variantId: svc.variant.id, quantity: "2" }] });
    const sale = await s.cp.sales.commit({ quoteId: q.quoteId, quoteVersion: q.quoteVersion, siteId: s.siteId, channel: "POS", lines: [{ quoteLineId: "s" }] }, { idempotencyKey: key() });
    expect(sale.lines[0]!.stockCause.kind).toBe("NONE");
    expect((await movements(s, svc.variant.id)).length).toBe(0);
    expect(await codeOf(s.cp.inventory.receive({ siteId: s.siteId, locationId: s.storeLoc, receiptRef: "S", lines: [{ variantId: svc.variant.id, quantity: "1" }] }, { idempotencyKey: key() }))).not.toBe("OK");
  });

  it("a bundle sale moves each component exactly once", async () => {
    const s = await shop();
    const oil = await item(s, { sku: "OIL", stock: "20", cost: "5" });
    const filter = await item(s, { sku: "FLT", stock: "5", cost: "8" });
    const labour = await item(s, { sku: "LAB", type: "SERVICE" });
    const kit = await item(s, { sku: "KIT-VIDANGE", type: "BUNDLE", price: "89", components: [{ variantId: oil.variant.id, quantity: "4" }, { variantId: filter.variant.id, quantity: "1" }, { variantId: labour.variant.id, quantity: "1" }] });
    const av = await s.cp.inventory.checkAvailability({ siteId: s.siteId, lines: [{ variantId: kit.variant.id, quantity: "1" }] });
    expect(av[0]!.available).toBe("5");
    const q = await s.cp.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ lineId: "k", variantId: kit.variant.id, quantity: "2" }] });
    await s.cp.sales.commit({ quoteId: q.quoteId, quoteVersion: q.quoteVersion, siteId: s.siteId, channel: "POS", lines: [{ quoteLineId: "k" }] }, { idempotencyKey: key() });
    expect(await onHand(s, oil.variant.id)).toBe(12);
    expect(await onHand(s, filter.variant.id)).toBe(3);
    expect((await movements(s, oil.variant.id)).filter((m) => m.reason === "SALE").length).toBe(1);
    expect((await movements(s, filter.variant.id)).filter((m) => m.reason === "SALE").length).toBe(1);
    expect((await movements(s, kit.variant.id)).length).toBe(0);
    expect((await movements(s, labour.variant.id)).length).toBe(0);
    // a cycle is refused
    expect(await codeOf(s.cp.catalog.setComposition(oil.variant.id, [{ variantId: kit.variant.id, quantity: "1" }]))).not.toBe("OK");
  });
});

describe("concurrency", () => {
  it("two simultaneous sales of the last unit: exactly one succeeds", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "LAST", price: "15", stock: "1" });
    const c1 = s.world.as({ roles: ["cashier"], actorId: "c1" });
    const c2 = s.world.as({ roles: ["cashier"], actorId: "c2" });
    const q1 = await c1.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ lineId: "x", variantId: variant.id, quantity: "1" }] });
    const q2 = await c2.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ lineId: "x", variantId: variant.id, quantity: "1" }] });
    const results = await Promise.allSettled([
      c1.sales.commit({ quoteId: q1.quoteId, quoteVersion: 1, siteId: s.siteId, channel: "POS", lines: [{ quoteLineId: "x" }] }, { idempotencyKey: key() }),
      c2.sales.commit({ quoteId: q2.quoteId, quoteVersion: 1, siteId: s.siteId, channel: "POS", lines: [{ quoteLineId: "x" }] }, { idempotencyKey: key() }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
    const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(isProductError(failed.reason) && failed.reason.code).toBe("INSUFFICIENT_STOCK");
    expect(await onHand(s, variant.id)).toBe(0);
    expect((await movements(s, variant.id)).filter((m) => m.reason === "SALE").length).toBe(1);
    const rec = await s.cp.inventory.reconcile({ siteId: s.siteId });
    expect(rec.discrepancies).toEqual([]);
  });

  it("concurrent reservations never over-allocate", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "RSV", stock: "3" });
    const res = await Promise.allSettled(
      [1, 2, 3, 4, 5].map((i) => s.world.as({ actorId: `u${i}` }).inventory.reserve({ ownerRef: { type: "Job", id: `J${i}` }, siteId: s.siteId, lines: [{ variantId: variant.id, quantity: "1" }] }, { idempotencyKey: key() })),
    );
    expect(res.filter((r) => r.status === "fulfilled").length).toBe(3);
    const bal = (await s.cp.inventory.listBalances({ siteId: s.siteId, variantId: variant.id }))[0]!;
    expect(bal.reserved).toBe("3");
  });
});

describe("workshop: reservation → fitting → sale", () => {
  it("produces exactly one exit movement and links the sale without a second exit", async () => {
    const s = await shop();
    const pad = await item(s, { sku: "PLAQ", price: "45", stock: "4", cost: "20" });
    const job = { type: "RepairOrder", id: "OR-1001" };
    const rsv = await s.cp.inventory.reserve({ ownerRef: job, siteId: s.siteId, ttlSeconds: null, lines: [{ lineId: "p", variantId: pad.variant.id, quantity: "2" }] }, { idempotencyKey: key() });
    expect(await onHand(s, pad.variant.id)).toBe(4);
    const cons = await s.cp.inventory.consume({ reservationId: rsv.id, lines: [{ lineId: "p", quantity: "2" }] }, { idempotencyKey: key() });
    expect(await onHand(s, pad.variant.id)).toBe(2);
    const q = await s.cp.pricing.quote({ currency: "EUR", channel: "WORKSHOP", lines: [{ lineId: "q1", variantId: pad.variant.id, quantity: "2" }] });
    const commit = (k: string) =>
      s.cp.sales.commit({ quoteId: q.quoteId, quoteVersion: 1, siteId: s.siteId, channel: "WORKSHOP", orderRef: job, lines: [{ quoteLineId: "q1", consumptionRef: { consumptionId: cons.id, lineId: "p" } }] }, { idempotencyKey: k });
    const k = key("sale");
    const sale = await commit(k);
    expect(sale.lines[0]!.stockCause.kind).toBe("CONSUMPTION");
    expect(sale.lines[0]!.unitCost.amount).toBe("20.000000");
    // retry of the same commit (network) = same sale, no second invoice/exit
    expect((await commit(k)).id).toBe(sale.id);
    // a second sale on the same consumption is refused (no double invoicing)
    expect(await codeOf(commit(key("sale")))).toBe("CONSUMPTION_ALREADY_LINKED");
    const exits = (await movements(s, pad.variant.id)).filter((m) => m.delta.startsWith("-"));
    expect(exits.length).toBe(1);
    expect(exits[0]!.reason).toBe("CONSUMPTION");
    expect(await onHand(s, pad.variant.id)).toBe(2);
  });

  it("expired reservations are released once and can no longer be consumed", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "EXP", stock: "2" });
    const rsv = await s.cp.inventory.reserve({ ownerRef: { type: "Cart", id: "c1" }, siteId: s.siteId, ttlSeconds: 60, lines: [{ lineId: "a", variantId: variant.id, quantity: "2" }] }, { idempotencyKey: key() });
    s.world.clock.advanceSeconds(120);
    expect(await codeOf(s.cp.inventory.consume({ reservationId: rsv.id, lines: [{ lineId: "a", quantity: "1" }] }, { idempotencyKey: key() }))).toBe("RESERVED_EXPIRED");
    expect((await s.cp.inventory.expireReservations()).expired).toEqual([rsv.id]);
    expect((await s.cp.inventory.expireReservations()).expired).toEqual([]);
    expect((await s.cp.inventory.listBalances({ siteId: s.siteId, variantId: variant.id }))[0]!.reserved).toBe("0");
  });
});

describe("transfers and counts", () => {
  it("transfer with a loss keeps the ledger exact", async () => {
    const s = await shop();
    const site2 = await s.cp.inventory.createSite({ code: "S2", name: "Dépôt", currency: "EUR" });
    const loc2 = await s.cp.inventory.createLocation({ siteId: site2.id, code: "WH", name: "Stock", type: "WAREHOUSE" });
    const { variant } = await item(s, { sku: "TRF", stock: "10", cost: "4" });
    const t = await s.cp.inventory.createTransfer({ fromSiteId: s.siteId, fromLocationId: s.storeLoc, toSiteId: site2.id, toLocationId: loc2.id, lines: [{ lineId: "t1", variantId: variant.id, quantity: "6" }] }, { idempotencyKey: key() });
    await s.cp.inventory.dispatchTransfer(t.id, { idempotencyKey: key() });
    expect(await onHand(s, variant.id)).toBe(4);
    await s.cp.inventory.receiveTransfer(t.id, [{ lineId: "t1", quantity: "5" }], { idempotencyKey: key() });
    const closed = await s.cp.inventory.closeTransfer(t.id, "carton endommagé", { idempotencyKey: key() });
    expect(closed.state).toBe("CLOSED_WITH_DISCREPANCY");
    const b2 = await s.cp.inventory.listBalances({ siteId: site2.id, variantId: variant.id });
    expect(b2.reduce((a, b) => a + Number(b.onHand), 0)).toBe(5);
    const transit = await s.cp.inventory.listBalances({ siteId: s.siteId, variantId: variant.id });
    expect(transit.filter((b) => b.locationId !== s.storeLoc).reduce((a, b) => a + Number(b.onHand), 0)).toBe(0);
    expect((await s.cp.inventory.reconcile({ siteId: s.siteId })).discrepancies).toEqual([]);
    expect((await s.cp.inventory.reconcile({ siteId: site2.id })).discrepancies).toEqual([]);
  });

  it("a count with movements during counting requires a decision; deltas are applied, not absolute overwrite", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "CNT", price: "3", stock: "10" });
    const count = await s.cp.inventory.openCount({ siteId: s.siteId, locationId: s.storeLoc, blind: true }, { idempotencyKey: key() });
    const counter = s.world.as({ roles: ["stock_manager"], actorId: "counter" });
    const blind = await counter.inventory.getCount(count.id);
    expect(JSON.stringify(blind)).not.toContain('"expected":"10"');
    await s.cp.inventory.recordCount(count.id, { variantId: variant.id, quantity: "9" }, { idempotencyKey: key() });
    // a sale happens while counting
    const q = await s.cp.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ lineId: "a", variantId: variant.id, quantity: "1" }] });
    await s.cp.sales.commit({ quoteId: q.quoteId, quoteVersion: 1, siteId: s.siteId, channel: "POS", lines: [{ quoteLineId: "a" }] }, { idempotencyKey: key() });
    const submitted = await s.cp.inventory.submitCount(count.id, { idempotencyKey: key() });
    const line = submitted.review!.find((l) => l.variantId === variant.id)!;
    expect(line.movedDuringCount).toBe(true);
    expect(await codeOf(s.cp.inventory.approveCount(count.id, {}, { idempotencyKey: key() }))).toBe("COUNT_STATE_INVALID");
    await s.cp.inventory.approveCount(count.id, { [variant.id]: { reason: "vente pendant comptage vérifiée" } }, { idempotencyKey: key() });
    // counted 9 when 10 were expected → −1, applied on top of the sale (10 − 1 sale − 1 count delta)
    expect(await onHand(s, variant.id)).toBe(8);
    expect((await s.cp.inventory.reconcile({ siteId: s.siteId })).discrepancies).toEqual([]);
  });
});
