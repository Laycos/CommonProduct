import type { CommandOptions } from "../contracts/common.js";
import { ProductError } from "../contracts/errors.js";
import { PurchaseOrderInputSchema, type InventoryBalance, type PurchaseOrder, type PurchaseOrderInput, type Site } from "../contracts/inventory.js";
import type { Variant } from "../contracts/product.js";
import { formatQty, parseQty, parseScaled } from "../domain/decimal.js";
import type { Kernel } from "../infrastructure/kernel.js";
import { COLLECTIONS } from "../infrastructure/store.js";
import { parseInput } from "../infrastructure/validate.js";

/** Purchase orders (optional) and replenishment suggestions — never automatic purchasing. */
export class ProcurementService {
  constructor(private readonly k: Kernel) {}

  async createPurchaseOrder(input: PurchaseOrderInput, opts: CommandOptions = {}): Promise<PurchaseOrder> {
    this.k.authorize("procurement:write", { siteId: input.siteId });
    const p = parseInput(PurchaseOrderInputSchema, input, "purchase order");
    return this.k.command("procurement.create", opts.idempotencyKey, input, async (tx) => {
      const site = await tx.require<Site>(COLLECTIONS.sites, p.siteId, "site");
      if (site.currency !== p.currency) throw new ProductError("CURRENCY_MISMATCH", { message: `site currency is ${site.currency}` });
      const scale = this.k.currencies.scale(p.currency) + 4;
      const lines: PurchaseOrder["lines"] = [];
      for (const [i, l] of p.lines.entries()) {
        const v = await tx.require<Variant>(COLLECTIONS.variants, l.variantId, "variant");
        if (!v.stockTracked) throw new ProductError("INVALID_ARGUMENT", { message: `${v.sku} is not stock-tracked` });
        if (l.unitCost) parseScaled(l.unitCost, scale, "unitCost");
        lines.push({ lineId: l.lineId ?? `P${i + 1}`, variantId: v.id, quantity: formatQty(parseQty(l.quantity, v.unit.precision)), received: "0", ...(l.unitCost ? { unitCost: l.unitCost } : {}) });
      }
      const id = this.k.newId("po");
      return tx.create(COLLECTIONS.purchaseOrders, id, { ...p, id, dataSpaceId: this.k.ctx.dataSpaceId, state: "DRAFT", lines, history: [{ at: tx.now, actorId: this.k.actorId, action: "CREATED" }] }) as PurchaseOrder;
    });
  }

  private async setState(id: string, from: PurchaseOrder["state"][], to: PurchaseOrder["state"], action: string, opts: CommandOptions): Promise<PurchaseOrder> {
    return this.k.command(`procurement.${action}`, opts.idempotencyKey, { id }, async (tx) => {
      const po = await tx.require<PurchaseOrder>(COLLECTIONS.purchaseOrders, id, "purchase order");
      this.k.authorizeSite(po.siteId);
      if (!from.includes(po.state)) throw new ProductError("PO_STATE_INVALID", { details: { state: po.state, to } });
      this.k.audit(tx, { action: `po.${action}`, target: { type: "PurchaseOrder", id }, before: { state: po.state }, after: { state: to }, ...(opts.reason ? { reason: opts.reason } : {}) });
      return tx.update(COLLECTIONS.purchaseOrders, id, { ...po, state: to, history: [...po.history, { at: tx.now, actorId: this.k.actorId, action: action.toUpperCase(), ...(opts.reason ? { detail: opts.reason } : {}) }] });
    });
  }

  async approve(id: string, opts: CommandOptions = {}): Promise<PurchaseOrder> {
    this.k.authorize("procurement:approve");
    return this.setState(id, ["DRAFT"], "APPROVED", "approve", opts);
  }

  async cancel(id: string, opts: CommandOptions = {}): Promise<PurchaseOrder> {
    this.k.authorize("procurement:approve");
    return this.setState(id, ["DRAFT", "APPROVED"], "CANCELLED", "cancel", opts);
  }

  /** Closes a partially received order (remaining quantity no longer expected). */
  async close(id: string, opts: CommandOptions = {}): Promise<PurchaseOrder> {
    this.k.authorize("procurement:approve");
    return this.setState(id, ["PARTIAL"], "RECEIVED", "close", opts);
  }

  async get(id: string): Promise<PurchaseOrder | null> {
    this.k.authorize("stock:read");
    return this.k.store.get<PurchaseOrder>(COLLECTIONS.purchaseOrders, id);
  }

  /**
   * Replenishment suggestions: sellable available + open PO quantities below
   * the variant reorder point. A suggestion, never an order.
   */
  async suggestReplenishment(siteId: string): Promise<Array<{ variantId: string; sku: string; available: string; incoming: string; reorderPoint: string; suggestedQuantity: string; leadTimeDays?: number }>> {
    this.k.authorize("stock:read", { siteId });
    const variants = (await this.k.store.all<Variant>(COLLECTIONS.variants, [], 100000)).filter((v) => v.stockTracked && v.active && v.reorderPoint !== undefined);
    const balances = await this.k.store.all<InventoryBalance>(COLLECTIONS.balances, [{ field: "siteId", op: "==", value: siteId }], 200000);
    const pos = (await this.k.store.all<PurchaseOrder>(COLLECTIONS.purchaseOrders, [{ field: "siteId", op: "==", value: siteId }], 20000)).filter((p) => p.state === "APPROVED" || p.state === "PARTIAL" || p.state === "DRAFT");
    const out = [];
    for (const v of variants) {
      const avail = balances.filter((b) => b.variantId === v.id && b.sellable).reduce((s, b) => s + parseQty(b.onHand) - parseQty(b.reserved), 0n);
      const incoming = pos.flatMap((p) => p.lines).filter((l) => l.variantId === v.id).reduce((s, l) => s + parseQty(l.quantity) - parseQty(l.received), 0n);
      const rp = parseQty(v.reorderPoint!);
      if (avail + incoming <= rp) {
        out.push({ variantId: v.id, sku: v.sku, available: formatQty(avail), incoming: formatQty(incoming), reorderPoint: v.reorderPoint!, suggestedQuantity: formatQty(rp * 2n - avail - incoming), ...(v.reorderLeadTimeDays !== undefined ? { leadTimeDays: v.reorderLeadTimeDays } : {}) });
      }
    }
    return out;
  }
}
