import { CommonBaseError, type StorageAdapter } from "@n4a/commonbase";
import { describe, expect, it } from "vitest";
import { createCommonProducts, createInMemoryCommonBase, isProductError } from "../src/index.js";
import { actor, FakeClock } from "../src/testing/index.js";
import { item, key, shop, type Shop } from "./helpers/fixtures.js";

const codeOf = async (p: Promise<unknown>) => p.then(() => "OK", (e: unknown) => (isProductError(e) ? e.code : String(e)));
const onHand = async (s: Shop, variantId: string, locationId = s.storeLoc) =>
  (await s.cp.inventory.listBalances({ siteId: s.siteId, variantId })).filter((b) => b.locationId === locationId).reduce((a, b) => a + Number(b.onHand), 0);

async function sell(s: Shop, variantId: string, qty: string, channel = "POS") {
  const q = await s.cp.pricing.quote({ currency: "EUR", channel, lines: [{ lineId: "l1", variantId, quantity: qty }] });
  return s.cp.sales.commit({ quoteId: q.quoteId, quoteVersion: q.quoteVersion, siteId: s.siteId, channel, lines: [{ quoteLineId: "l1" }] }, { idempotencyKey: key("sale") });
}

describe("sales", () => {
  it("prices come from the server quote; sale lines must match it", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "A", price: "10", stock: "5" });
    const q = await s.cp.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ lineId: "l1", variantId: variant.id, quantity: "1" }] });
    expect(await codeOf(s.cp.sales.commit({ quoteId: q.quoteId, quoteVersion: 1, siteId: s.siteId, channel: "POS", lines: [{ quoteLineId: "zz" }] }, { idempotencyKey: key() }))).toBe("INVALID_ARGUMENT");
    const sale = await s.cp.sales.commit({ quoteId: q.quoteId, quoteVersion: 1, siteId: s.siteId, channel: "POS", lines: [{ quoteLineId: "l1" }] }, { idempotencyKey: key() });
    expect(sale.lines[0]!.unitPrice).toBe("10.00");
    expect(sale.lines[0]!.unitCost.quality).toBe("MISSING");
  });

  it("prepare reserves, commit consumes the reservation (one exit), cancel releases", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "W", price: "20", stock: "3" });
    const q = await s.cp.pricing.quote({ currency: "EUR", channel: "WEB", lines: [{ lineId: "l1", variantId: variant.id, quantity: "2" }] });
    const prepared = await s.cp.sales.prepare({ quoteId: q.quoteId, quoteVersion: 1, siteId: s.siteId, channel: "WEB" }, { idempotencyKey: key() });
    expect(prepared.state).toBe("RESERVED");
    const av = await s.cp.inventory.checkAvailability({ siteId: s.siteId, lines: [{ variantId: variant.id }] });
    expect(av[0]!.available).toBe("1");
    const sale = await s.cp.sales.commit({ saleId: prepared.id, quoteId: q.quoteId, quoteVersion: 1, siteId: s.siteId, channel: "WEB", lines: [{ quoteLineId: "l1" }] }, { idempotencyKey: key() });
    expect(sale.state).toBe("COMMITTED");
    expect(await onHand(s, variant.id)).toBe(1);
    const mv = (await s.cp.inventory.listMovements({ variantId: variant.id })).items.filter((m) => m.reason === "SALE");
    expect(mv.length).toBe(1);

    const q2 = await s.cp.pricing.quote({ currency: "EUR", channel: "WEB", lines: [{ lineId: "l1", variantId: variant.id, quantity: "1" }] });
    const p2 = await s.cp.sales.prepare({ quoteId: q2.quoteId, quoteVersion: 1, siteId: s.siteId, channel: "WEB" }, { idempotencyKey: key() });
    await s.cp.sales.cancel(p2.id, "client parti", { idempotencyKey: key() });
    expect((await s.cp.inventory.checkAvailability({ siteId: s.siteId, lines: [{ variantId: variant.id }] }))[0]!.available).toBe("1");
  });
});

describe("returns", () => {
  it("cannot return more than sold, across several returns", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "R", price: "10", stock: "5" });
    const sale = await sell(s, variant.id, "2");
    const line = sale.lines[0]!.lineId;
    await s.cp.sales.returnItems({ saleId: sale.id, lines: [{ saleLineId: line, quantity: "1", disposition: "RESTOCK", reason: "erreur", locationId: s.storeLoc }] }, { idempotencyKey: key() });
    expect(await codeOf(s.cp.sales.returnItems({ saleId: sale.id, lines: [{ saleLineId: line, quantity: "2", disposition: "RESTOCK", reason: "erreur", locationId: s.storeLoc }] }, { idempotencyKey: key() }))).toBe("RETURN_EXCEEDS_SOLD");
    const r = await s.cp.sales.returnItems({ saleId: sale.id, lines: [{ saleLineId: line, quantity: "1", disposition: "QUARANTINE", condition: "OPENED", reason: "emballage ouvert" }] }, { idempotencyKey: key() });
    expect(r.lines[0]!.gross).toBe("10.00");
    expect(await onHand(s, variant.id)).toBe(4);
    expect(await onHand(s, variant.id, s.quarantineLoc)).toBe(1);
    expect((await s.cp.inventory.checkAvailability({ siteId: s.siteId, lines: [{ variantId: variant.id }] }))[0]!.available).toBe("4");
    expect((await s.cp.sales.getSale(sale.id))?.state).toBe("RETURNED");
  });

  it("a mounted (workshop-consumed) part is not restocked without manager approval", async () => {
    const s = await shop();
    const pad = await item(s, { sku: "PAD", price: "45", stock: "2" });
    const rsv = await s.cp.inventory.reserve({ ownerRef: { type: "RepairOrder", id: "OR-7" }, siteId: s.siteId, ttlSeconds: null, lines: [{ lineId: "p", variantId: pad.variant.id, quantity: "1" }] }, { idempotencyKey: key() });
    const cons = await s.cp.inventory.consume({ reservationId: rsv.id, lines: [{ lineId: "p", quantity: "1" }] }, { idempotencyKey: key() });
    const q = await s.cp.pricing.quote({ currency: "EUR", channel: "WORKSHOP", lines: [{ lineId: "l1", variantId: pad.variant.id, quantity: "1" }] });
    const sale = await s.cp.sales.commit({ quoteId: q.quoteId, quoteVersion: 1, siteId: s.siteId, channel: "WORKSHOP", lines: [{ quoteLineId: "l1", consumptionRef: { consumptionId: cons.id, lineId: "p" } }] }, { idempotencyKey: key() });
    const cashier = s.world.as({ roles: ["cashier"] });
    const ret = { saleId: sale.id, lines: [{ saleLineId: sale.lines[0]!.lineId, quantity: "1", disposition: "RESTOCK" as const, condition: "MOUNTED" as const, reason: "démonté", locationId: s.storeLoc }] };
    expect(await codeOf(cashier.sales.returnItems(ret, { idempotencyKey: key() }))).toBe("RETURN_NOT_ALLOWED");
    expect(await onHand(s, pad.variant.id)).toBe(1);
    // controlled path: scrap (no stock), or quarantine for inspection
    const r = await cashier.sales.returnItems({ ...ret, lines: [{ ...ret.lines[0]!, disposition: "SCRAP" }] }, { idempotencyKey: key() });
    expect(r.lines[0]!.movementId).toBeNull();
    expect(await onHand(s, pad.variant.id)).toBe(1);
  });
});

describe("crash after an external effect", () => {
  function flaky() {
    const base = createInMemoryCommonBase({ appId: "test-app", authoritative: true });
    let failNext = 0;
    const inner = base.adapter;
    const adapter: StorageAdapter = {
      mode: inner.mode,
      get: (...a) => inner.get(...a),
      getMany: (...a) => inner.getMany(...a),
      put: (...a) => inner.put(...a),
      delete: (...a) => inner.delete(...a),
      list: (...a) => inner.list(...a),
      count: (...a) => inner.count(...a),
      writeBatch: async (scope, ops) => {
        if (failNext > 0) {
          failNext--;
          throw new CommonBaseError("NETWORK_ERROR", { message: "simulated crash" });
        }
        return inner.writeBatch(scope, ops);
      },
    };
    return { base: { ...base, adapter }, failWrites: (n: number) => (failNext = n) };
  }

  it("payment captured then commit fails: a reconciliation case is opened, retry with the same key commits once, no automatic repayment", async () => {
    const f = flaky();
    const clock = new FakeClock();
    const cp = createCommonProducts({ base: f.base, clock, context: actor(), currencies: { EUR: 2 } });
    const s: Shop = await shop({ world: { base: f.base, clock, as: () => cp } });
    const { variant } = await item(s, { sku: "PAY", price: "30", stock: "2" });
    const q = await cp.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ lineId: "l1", variantId: variant.id, quantity: "1" }] });
    const input = { quoteId: q.quoteId, quoteVersion: 1, siteId: s.siteId, channel: "POS", paymentAlreadyCaptured: true, externalRefs: [{ type: "Payment", id: "pay_123" }], lines: [{ quoteLineId: "l1" }] };
    const k = key("sale");
    f.failWrites(1);
    const e = await cp.sales.commit(input, { idempotencyKey: k }).catch((x: unknown) => x);
    expect(isProductError(e) && e.code).toBe("RECONCILIATION_REQUIRED");
    const cases = await cp.sales.listReconciliations("OPEN");
    expect(cases.length).toBe(1);
    expect(cases[0]!.refs).toContainEqual({ type: "Payment", id: "pay_123" });
    expect(await onHand(s, variant.id)).toBe(2);
    const sale = await cp.sales.commit(input, { idempotencyKey: k });
    const again = await cp.sales.commit(input, { idempotencyKey: k });
    expect(again.id).toBe(sale.id);
    expect(await onHand(s, variant.id)).toBe(1);
    expect((await cp.sales.listSales()).items.length).toBe(1);
    await cp.sales.resolveReconciliation(cases[0]!.id, "vente validée au 2e essai, paiement unique vérifié", { idempotencyKey: key() });
    expect((await cp.sales.listReconciliations("OPEN")).length).toBe(0);
  });

  it("stock gone after payment: case opened, nothing sold", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "GONE", price: "30", stock: "1" });
    const q = await s.cp.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ lineId: "l1", variantId: variant.id, quantity: "1" }] });
    await sell(s, variant.id, "1");
    const e = await s.cp.sales.commit({ quoteId: q.quoteId, quoteVersion: 1, siteId: s.siteId, channel: "POS", paymentAlreadyCaptured: true, lines: [{ quoteLineId: "l1" }] }, { idempotencyKey: key() }).catch((x: unknown) => x);
    expect(isProductError(e) && e.code).toBe("RECONCILIATION_REQUIRED");
    expect(isProductError(e) && e.details.cause).toBe("INSUFFICIENT_STOCK");
    expect((await s.cp.sales.listSales()).items.length).toBe(1);
  });
});
