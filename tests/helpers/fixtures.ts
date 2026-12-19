import { createTestWorld, type TestWorld } from "../../src/testing/index.js";
import type { CommonProducts } from "../../src/index.js";

let seq = 0;
export const key = (p = "k") => `${p}-${Date.now().toString(36)}-${++seq}-xyz`;

export interface Shop {
  world: TestWorld;
  cp: CommonProducts;
  siteId: string;
  storeLoc: string;
  quarantineLoc: string;
  workshopLoc: string;
  bookId: string;
}

/** A site (EUR by default) with store/quarantine/workshop locations and a standard price book. */
export async function shop(opts: { currency?: string; world?: TestWorld; dataSpaceId?: string } = {}): Promise<Shop> {
  const world = opts.world ?? createTestWorld();
  const cp = world.as(opts.dataSpaceId ? { dataSpaceId: opts.dataSpaceId, tenantId: opts.dataSpaceId } : {});
  const currency = opts.currency ?? "EUR";
  const site = await cp.inventory.createSite({ code: "S1", name: "Magasin 1", currency, channels: ["POS", "WORKSHOP", "WEB"] });
  const store = await cp.inventory.createLocation({ siteId: site.id, code: "STORE", name: "Surface de vente", type: "STORE" });
  const q = await cp.inventory.createLocation({ siteId: site.id, code: "QUAR", name: "Quarantaine", type: "QUARANTINE" });
  const w = await cp.inventory.createLocation({ siteId: site.id, code: "ATELIER", name: "Atelier", type: "WORKSHOP", sellable: false });
  const book = await cp.pricing.createPricebook({ name: `Standard ${currency}`, currency, isStandard: true, priority: 0 });
  return { world, cp, siteId: site.id, storeLoc: store.id, quarantineLoc: q.id, workshopLoc: w.id, bookId: book.id };
}

/** Active stock item with one variant, a price and optionally a barcode and stock. */
export async function item(
  s: Shop,
  o: { sku: string; name?: string; price?: string; ean?: string; stock?: string; cost?: string; type?: "STOCK_ITEM" | "SERVICE" | "CONSUMABLE" | "BUNDLE"; tracking?: "NONE" | "LOT" | "SERIAL"; components?: Array<{ variantId: string; quantity: string }> },
) {
  const { cp } = s;
  const r = await cp.catalog.createProduct({
    name: o.name ?? `Produit ${o.sku}`,
    type: o.type ?? "STOCK_ITEM",
    variants: [{ sku: o.sku, tracking: o.tracking ?? "NONE", ...(o.components ? { components: o.components } : {}) }],
  });
  const variant = r.variants[0]!;
  if (o.ean) await cp.barcode.add({ variantId: variant.id, code: o.ean, role: "PRIMARY", primary: true });
  await cp.catalog.transition(r.product.id, "ACTIVE");
  if (o.price) await cp.pricing.addEntry({ pricebookId: s.bookId, variantId: variant.id, price: o.price, maxDiscountPercent: "10" });
  if (o.stock) {
    await cp.inventory.receive(
      { siteId: s.siteId, locationId: s.storeLoc, receiptRef: `R-${o.sku}`, lines: [{ variantId: variant.id, quantity: o.stock, ...(o.cost ? { unitCost: o.cost } : {}) }] },
      { idempotencyKey: key("rcv") },
    );
  }
  return { product: r.product, variant };
}
