import { describe, expect, it } from "vitest";
import { item, key, shop } from "./helpers/fixtures.js";

describe("definition of done (spec §11)", () => {
  it("created → scanned → received → priced → sold once → returned, with audit and exact stock", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "OIL-5W30", price: "39.90", ean: "4006381333931", stock: "5", cost: "20" });
    const res = await s.cp.barcode.resolve({ code: "4006381333931", purpose: "SALE" });
    expect(res.status).toBe("RESOLVED");
    expect(res.match?.variantId).toBe(variant.id);
    const q = await s.cp.pricing.quote({ currency: "EUR", channel: "POS", siteId: s.siteId, lines: [{ lineId: "l1", variantId: variant.id, quantity: "2" }] });
    expect(q.totals.gross).toBe("79.80");
    const sale = await s.cp.sales.commit(
      { quoteId: q.quoteId, quoteVersion: q.quoteVersion, siteId: s.siteId, channel: "POS", lines: [{ quoteLineId: "l1" }] },
      { idempotencyKey: key("sale") },
    );
    expect(sale.state).toBe("COMMITTED");
    const bal = await s.cp.inventory.listBalances({ siteId: s.siteId, variantId: variant.id });
    expect(bal.find((b) => b.locationId === s.storeLoc)?.onHand).toBe("3");
    const ret = await s.cp.sales.returnItems(
      { saleId: sale.id, lines: [{ saleLineId: sale.lines[0]!.lineId, quantity: "1", disposition: "RESTOCK", reason: "client", locationId: s.storeLoc }] },
      { idempotencyKey: key("ret") },
    );
    expect(ret.lines.length).toBe(1);
    const bal2 = await s.cp.inventory.listBalances({ siteId: s.siteId, variantId: variant.id });
    expect(bal2.find((b) => b.locationId === s.storeLoc)?.onHand).toBe("4");
    const mv = (await s.cp.inventory.listMovements({ variantId: variant.id })).items;
    expect(mv.map((m) => m.reason).sort()).toEqual(["RECEIPT", "RETURN_RESTOCK", "SALE"].sort());
    expect((await s.cp.inventory.reconcile({ siteId: s.siteId })).discrepancies).toEqual([]);
    expect((await s.cp.events.auditTrail({ type: "ProductReturn", id: ret.id })).length).toBeGreaterThan(0);
  });
});
