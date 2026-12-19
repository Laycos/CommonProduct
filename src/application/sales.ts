/**
 * Product sales & returns.
 *
 * Single-exit rule (spec §2): each physical exit has exactly one cause.
 *  - Counter sale: allocation + exit movement + ProductSale in ONE atomic batch.
 *  - Prepared sale (intent before payment): reservation, then commit consumes it.
 *  - Workshop: reserve → consume (the exit) → sale line links the consumption,
 *    creating NO movement.
 * The application owns invoices and payments; a sale is never "paid" here.
 */
import type { CommandOptions, Page, Ref } from "../contracts/common.js";
import { isProductError, ProductError } from "../contracts/errors.js";
import type { Consumption, Location, Reservation, Site, UnitCostSnapshot } from "../contracts/inventory.js";
import type { Quote, QuoteLine } from "../contracts/pricing.js";
import type { Variant } from "../contracts/product.js";
import {
  ReturnSchema,
  SaleCommitSchema,
  SaleIntentSchema,
  type ProductReturn,
  type ProductSale,
  type ProductSaleLine,
  type ReconciliationCase,
  type ReturnInput,
  type SaleCommitInput,
  type SaleIntentInput,
} from "../contracts/sales.js";
import { divRound, formatQty, parseQty, parseScaled, QTY_ONE } from "../domain/decimal.js";
import type { Kernel } from "../infrastructure/kernel.js";
import { COLLECTIONS, type Doc, type UnitOfWork } from "../infrastructure/store.js";
import { parseInput } from "../infrastructure/validate.js";
import type { InventoryService } from "./inventory.js";
import { Ledger, stockNeeds } from "./ledger.js";
import type { PricingService } from "./pricing.js";

const zero = "0";

function snapshotLine(q: QuoteLine, unitCost: UnitCostSnapshot, stockCause: ProductSaleLine["stockCause"], extra: Partial<ProductSaleLine> = {}): ProductSaleLine {
  return {
    lineId: q.lineId,
    variantId: q.variantId,
    productId: q.productId,
    sku: q.sku,
    name: q.name,
    productType: q.productType,
    quantity: q.quantity,
    baseQuantity: q.baseQuantity,
    unit: q.unit,
    unitPrice: q.unitPrice,
    taxMode: q.taxMode,
    discount: q.discount,
    taxRate: q.taxRate,
    fiscalCategory: q.fiscalCategory,
    net: q.net,
    tax: q.tax,
    gross: q.gross,
    ruleId: q.ruleId,
    unitCost,
    stockCause,
    returnedQuantity: zero,
    ...extra,
  };
}

export class SalesService {
  constructor(
    private readonly k: Kernel,
    private readonly pricing: PricingService,
    private readonly inventory: InventoryService,
  ) {}

  /**
   * Demo / local / offline stores may record demo sales (flagged isDemo) but
   * never a real sale: anything tied to a real payment or invoice is refused.
   */
  private assertRealSaleAllowed(c: { paymentAlreadyCaptured: boolean; externalRefs: Array<{ type: string }> }): void {
    if (!this.k.demo) return;
    if (c.paymentAlreadyCaptured || c.externalRefs.length) {
      throw new ProductError("NON_AUTHORITATIVE_STORE", { message: "Real sales (payment/invoice references) are blocked in demo/local/offline mode." });
    }
  }

  /**
   * Sale intent before an external payment: validates the quote and reserves
   * stock. Returns a RESERVED sale to commit (or cancel) afterwards.
   */
  async prepare(input: SaleIntentInput, opts: CommandOptions = {}): Promise<ProductSale> {
    this.k.authorize("sales:commit", { siteId: input.siteId });
    const s = parseInput(SaleIntentSchema, input, "sale intent");
    if (!opts.idempotencyKey) throw new ProductError("INVALID_ARGUMENT", { message: "prepare requires an idempotencyKey" });
    const { quote } = await this.pricing.revalidate(s.quoteId, s.quoteVersion);
    if (quote.siteId && quote.siteId !== s.siteId) throw new ProductError("INVALID_ARGUMENT", { message: "quote priced for another site" });
    return this.k.command("sales.prepare", opts.idempotencyKey, input, async (tx) => {
      const saleId = this.k.newId("sale");
      const rsv = await this.inventory.reserveInTx(tx, {
        ownerRef: { type: "ProductSale", id: saleId },
        siteId: s.siteId,
        ttlSeconds: s.ttlSeconds,
        channel: s.channel,
        lines: quote.lines.map((l) => ({ lineId: l.lineId, variantId: l.variantId, quantity: l.baseQuantity })),
      });
      return tx.create(COLLECTIONS.sales, saleId, {
        id: saleId,
        dataSpaceId: this.k.ctx.dataSpaceId,
        state: "RESERVED",
        channel: s.channel,
        siteId: s.siteId,
        currency: quote.currency,
        quoteId: quote.quoteId,
        quoteVersion: quote.quoteVersion,
        lines: [],
        totals: quote.totals,
        ...(s.orderRef ? { orderRef: s.orderRef } : {}),
        externalRefs: [],
        reservationId: rsv.id,
        actorId: this.k.actorId,
        isDemo: this.k.demo,
        history: [{ at: tx.now, actorId: this.k.actorId, action: "RESERVED" }],
      }) as ProductSale;
    });
  }

  /**
   * Commits a product sale idempotently. Prices are re-computed server-side
   * from the quote (divergence → QUOTE_DIVERGED / PRICE_EXPIRED). When the
   * application states the payment was already captured, any failure opens a
   * reconciliation case and throws RECONCILIATION_REQUIRED (no re-payment).
   */
  async commit(input: SaleCommitInput, opts: CommandOptions = {}): Promise<ProductSale> {
    this.k.authorize("sales:commit", { siteId: input.siteId });
    const c = parseInput(SaleCommitSchema, input, "sale commit");
    if (!opts.idempotencyKey) throw new ProductError("INVALID_ARGUMENT", { message: "commit requires an idempotencyKey" });
    this.k.assertChannel(c.channel);
    this.assertRealSaleAllowed(c);
    try {
      return await this.commitInner(c, opts.idempotencyKey, input);
    } catch (e) {
      if (!c.paymentAlreadyCaptured || isProductError(e, "IDEMPOTENCY_KEY_REUSED") || isProductError(e, "FORBIDDEN")) throw e;
      const kind = isProductError(e, "RESERVED_EXPIRED") ? "RESERVATION_EXPIRED_AFTER_PAYMENT" : "PAYMENT_WITHOUT_COMMIT";
      const cause = isProductError(e) ? e.code : "ERROR";
      let caseId: string | null = null;
      try {
        const rc = await this.openReconciliation(
          { kind, refs: [{ type: "Quote", id: c.quoteId }, ...(c.saleId ? [{ type: "ProductSale", id: c.saleId }] : []), ...c.externalRefs, ...(c.orderRef ? [c.orderRef] : [])], detail: `commit failed: ${cause}` },
          { idempotencyKey: `rc-${opts.idempotencyKey}` },
        );
        caseId = rc.id;
      } catch {
        // storage still down: the app must keep its own payment reference and retry the commit (same key)
      }
      // Never refund or re-charge automatically: a human resolves the case.
      throw new ProductError("RECONCILIATION_REQUIRED", { details: { caseId, cause }, cause: e, retryable: caseId === null || (isProductError(e) && e.retryable) });
    }
  }

  private async commitInner(c: ReturnType<typeof SaleCommitSchema.parse>, idempotencyKey: string, raw: unknown): Promise<ProductSale> {
    // Server-side revalidation outside the batch (may persist a new quote version).
    const { quote } = await this.pricing.revalidate(c.quoteId, c.quoteVersion);
    if (quote.channel !== c.channel) throw new ProductError("INVALID_ARGUMENT", { message: "channel differs from quote" });
    if (quote.siteId && quote.siteId !== c.siteId) throw new ProductError("INVALID_ARGUMENT", { message: "quote priced for another site" });
    const byQuoteLine = new Map(quote.lines.map((l) => [l.lineId, l]));
    const ids = c.lines.map((l) => l.quoteLineId);
    if (new Set(ids).size !== ids.length || ids.length !== quote.lines.length || ids.some((id) => !byQuoteLine.has(id))) {
      throw new ProductError("INVALID_ARGUMENT", { message: "sale lines must match the quote lines exactly once" });
    }
    return this.k.command("sales.commit", idempotencyKey, raw, async (tx) => {
      const site = await tx.require<Site>(COLLECTIONS.sites, c.siteId, "site");
      if (site.currency !== quote.currency) throw new ProductError("CURRENCY_MISMATCH", { message: `site currency ${site.currency} ≠ quote ${quote.currency}` });
      const costScale = this.inventory.ledger.costScale(site.currency);
      let prepared: Doc<ProductSale> | null = null;
      let reservation: Doc<Reservation> | null = null;
      const saleId = c.saleId ?? this.k.newId("sale");
      if (c.saleId) {
        prepared = await tx.require<ProductSale>(COLLECTIONS.sales, c.saleId, "sale");
        if (prepared.state !== "RESERVED") throw new ProductError("SALE_NOT_MODIFIABLE", { details: { state: prepared.state } });
        if (prepared.quoteId !== quote.quoteId || prepared.quoteVersion !== quote.quoteVersion) throw new ProductError("QUOTE_DIVERGED", { message: "prepared sale bound to another quote version" });
      }
      const reservationId = prepared?.reservationId ?? c.reservationId;
      if (reservationId) {
        reservation = await tx.require<Reservation>(COLLECTIONS.reservations, reservationId, "reservation");
        if (reservation.siteId !== c.siteId) throw new ProductError("INVALID_ARGUMENT", { message: "reservation of another site" });
      }
      const lines: ProductSaleLine[] = [];
      const correlationId = this.k.ctx.traceId ?? saleId;
      const origin: Ref = { type: "ProductSale", id: saleId };
      for (const l of c.lines) {
        const q = byQuoteLine.get(l.quoteLineId)!;
        const v = await tx.require<Variant>(COLLECTIONS.variants, q.variantId, "variant");
        const baseQty = parseQty(q.baseQuantity);
        // 1) workshop: link an existing consumption → no new movement
        if (l.consumptionRef) {
          const cons = await tx.require<Consumption>(COLLECTIONS.consumptions, l.consumptionRef.consumptionId, "consumption");
          const cl = cons.lines.find((x) => x.lineId === l.consumptionRef!.lineId);
          if (!cl) throw new ProductError("NOT_FOUND", { message: "consumption line not found" });
          if (cl.variantId !== v.id) throw new ProductError("INVALID_ARGUMENT", { message: "consumption line is for another variant" });
          const writtenOff = cons.writeOffs.filter((w) => w.consumptionLineId === cl.lineId).reduce((s, w) => s + parseQty(w.quantity), 0n);
          const free = parseQty(cl.quantity) - parseQty(cl.linkedQuantity) - writtenOff;
          if (baseQty > free) throw new ProductError("CONSUMPTION_ALREADY_LINKED", { details: { consumptionId: cons.id, lineId: cl.lineId, free: formatQty(free) } });
          const nextCons = JSON.parse(JSON.stringify(cons)) as Consumption;
          const ncl = nextCons.lines.find((x) => x.lineId === cl.lineId)!;
          ncl.linkedQuantity = formatQty(parseQty(ncl.linkedQuantity) + baseQty);
          nextCons.links.push({ saleId, saleLineId: q.lineId, consumptionLineId: cl.lineId, quantity: q.baseQuantity });
          tx.update(COLLECTIONS.consumptions, cons.id, nextCons);
          lines.push(snapshotLine(q, cl.unitCost, { kind: "CONSUMPTION", consumptionId: cons.id, consumptionLineId: cl.lineId }, { consumptionRef: l.consumptionRef }));
          continue;
        }
        // 2) services and untracked items: no stock exit at all
        if (!v.stockTracked && !v.composition) {
          lines.push(snapshotLine(q, { amount: null, currency: site.currency, method: "HISTORICAL", quality: "MISSING" }, { kind: "NONE" }));
          continue;
        }
        // 3) reserved stock (prepared sale / explicit reservation)
        const rsvLineId = l.reservationLineId ?? (prepared ? q.lineId : undefined);
        if (reservation && rsvLineId) {
          const { reservation: updated, perLine } = await this.inventory.consumeInTx(tx, reservation, [{ lineId: rsvLineId, quantity: q.baseQuantity, serials: l.serials }], "SALE", origin);
          reservation = updated;
          const p = perLine.get(rsvLineId)!;
          lines.push(snapshotLine(q, p.unitCost, { kind: "SALE_MOVEMENT", movementIds: p.movementIds }, { ...(l.serials ? { serials: l.serials } : {}) }));
          continue;
        }
        // 4) counter sale: allocate + exit movement now, atomically with the sale
        const needs = [...(await stockNeeds((ids) => tx.getMany<Variant>(COLLECTIONS.variants, ids), v, baseQty))].map(([variantId, need]) => ({ variantId, need }));
        const movementIds: string[] = [];
        const costs: Array<{ qty: bigint; cost: UnitCostSnapshot }> = [];
        let serialPool = [...(l.serials ?? [])];
        for (const n of needs) {
          const allocs = await this.inventory.ledger.allocate(tx, { siteId: c.siteId, variantId: n.variantId, quantity: n.need, locationId: c.locationId, lotId: l.lotId, channel: c.channel });
          for (const a of allocs) {
            const comp = await tx.require<Variant>(COLLECTIONS.variants, n.variantId, "variant");
            let serials: string[] | undefined;
            if (comp.tracking === "SERIAL") {
              const count = Number(a.take / QTY_ONE);
              serials = serialPool.slice(0, count);
              serialPool = serialPool.slice(count);
            }
            const mv = await this.inventory.ledger.move(tx, {
              siteId: c.siteId,
              locationId: a.balance.locationId,
              variantId: n.variantId,
              lotId: a.balance.lotId,
              delta: -a.take,
              reason: "SALE",
              originRef: { ...origin, lineId: q.lineId },
              correlationId,
              ...(serials ? { serials } : {}),
            });
            movementIds.push(mv.movementId);
            costs.push({ qty: a.take, cost: mv.unitCost });
          }
        }
        const unitCost = v.composition ? bundleCost(costs, baseQty, site.currency, costScale) : Ledger.aggregateCost(costs, site.currency, costScale);
        lines.push(snapshotLine(q, unitCost, { kind: "SALE_MOVEMENT", movementIds }, { ...(l.lotId ? { lotId: l.lotId } : {}), ...(l.serials ? { serials: l.serials } : {}) }));
      }
      // any remaining reserved quantity of a prepared sale is released
      if (reservation && prepared && (reservation.state === "ACTIVE" || reservation.state === "PARTIALLY_CONSUMED")) {
        reservation = await this.inventory.releaseInTx(tx, reservation, "RELEASED");
      }
      const sale = {
        id: saleId,
        dataSpaceId: this.k.ctx.dataSpaceId,
        state: "COMMITTED" as const,
        channel: c.channel,
        siteId: c.siteId,
        currency: quote.currency,
        quoteId: quote.quoteId,
        quoteVersion: quote.quoteVersion,
        lines,
        totals: quote.totals,
        ...(c.orderRef ? { orderRef: c.orderRef } : prepared?.orderRef ? { orderRef: prepared.orderRef } : {}),
        externalRefs: c.externalRefs,
        ...(reservation ? { reservationId: reservation.id } : {}),
        committedAt: tx.now,
        actorId: this.k.actorId,
        isDemo: this.k.demo,
        history: [...(prepared?.history ?? []), { at: tx.now, actorId: this.k.actorId, action: "COMMITTED" }],
      };
      const saved = (prepared ? tx.update(COLLECTIONS.sales, saleId, sale) : tx.create(COLLECTIONS.sales, saleId, sale)) as ProductSale;
      this.k.emit(tx, {
        type: "ProductSaleCommitted",
        aggregateType: "ProductSale",
        aggregateId: saleId,
        aggregateVersion: tx.versionOf(COLLECTIONS.sales, saleId),
        siteId: c.siteId,
        correlationId,
        payload: { currency: quote.currency, gross: quote.totals.gross, lines: lines.map((x) => ({ variantId: x.variantId, quantity: x.baseQuantity, stockCause: x.stockCause.kind })), ...(c.orderRef ? { orderRef: c.orderRef } : {}) },
      });
      this.k.audit(tx, { action: "sale.commit", target: { type: "ProductSale", id: saleId }, after: { totals: quote.totals, lines: lines.length, channel: c.channel } });
      return saved;
    });
  }

  /** Cancels a sale before commit (releases its reservation). Committed sales are never deleted: use returns. */
  async cancel(saleId: string, reason: string, opts: CommandOptions = {}): Promise<ProductSale> {
    this.k.authorize("sales:cancel");
    return this.k.command("sales.cancel", opts.idempotencyKey, { saleId, reason }, async (tx) => {
      const sale = await tx.require<ProductSale>(COLLECTIONS.sales, saleId, "sale");
      this.k.authorizeSite(sale.siteId);
      if (sale.state === "CANCELLED") return sale;
      if (sale.state !== "DRAFT" && sale.state !== "RESERVED") throw new ProductError("SALE_NOT_MODIFIABLE", { details: { state: sale.state } });
      if (sale.reservationId) {
        const rsv = await tx.require<Reservation>(COLLECTIONS.reservations, sale.reservationId, "reservation");
        await this.inventory.releaseInTx(tx, rsv, "RELEASED");
      }
      const saved = tx.update(COLLECTIONS.sales, saleId, { ...sale, state: "CANCELLED" as const, history: [...sale.history, { at: tx.now, actorId: this.k.actorId, action: "CANCELLED", detail: reason }] });
      this.k.emit(tx, { type: "ProductSaleCancelled", aggregateType: "ProductSale", aggregateId: saleId, aggregateVersion: tx.versionOf(COLLECTIONS.sales, saleId), siteId: sale.siteId, payload: { reason } });
      return saved;
    });
  }

  /**
   * Total/partial return bounded by sold − already returned, at historical
   * prices and costs. RESTOCK creates a compensating movement into sellable
   * stock; QUARANTINE into a quarantine location; SCRAP no stock. Workshop
   * (consumed/mounted) goods cannot be restocked without manager approval.
   */
  async returnItems(input: ReturnInput, opts: CommandOptions = {}): Promise<ProductReturn> {
    this.k.authorize("sales:return");
    const r = parseInput(ReturnSchema, input, "return");
    if (!opts.idempotencyKey) throw new ProductError("INVALID_ARGUMENT", { message: "returnItems requires an idempotencyKey" });
    return this.k.command("sales.return", opts.idempotencyKey, input, async (tx) => {
      const sale = await tx.require<ProductSale>(COLLECTIONS.sales, r.saleId, "sale");
      this.k.authorizeSite(sale.siteId);
      if (sale.state !== "COMMITTED" && sale.state !== "PARTIAL_RETURN") throw new ProductError("RETURN_NOT_ALLOWED", { details: { state: sale.state } });
      const site = await tx.require<Site>(COLLECTIONS.sites, sale.siteId, "site");
      const scale = this.k.currencies.scale(sale.currency);
      const next: ProductSale = JSON.parse(JSON.stringify(sale));
      const returnId = this.k.newId("ret");
      const origin: Ref = { type: "ProductReturn", id: returnId };
      const out: ProductReturn["lines"] = [];
      let tNet = 0n;
      let tTax = 0n;
      let tGross = 0n;
      for (const [i, rl] of r.lines.entries()) {
        const line = next.lines.find((x) => x.lineId === rl.saleLineId);
        if (!line) throw new ProductError("NOT_FOUND", { message: `sale line ${rl.saleLineId}` });
        const v = await tx.require<Variant>(COLLECTIONS.variants, line.variantId, "variant");
        const qty = parseQty(rl.quantity, v.unit.precision);
        const sold = parseQty(line.baseQuantity);
        const already = parseQty(line.returnedQuantity);
        if (already + qty > sold) throw new ProductError("RETURN_EXCEEDS_SOLD", { details: { saleLineId: line.lineId, sold: line.baseQuantity, alreadyReturned: line.returnedQuantity, requested: rl.quantity } });
        const workshop = line.stockCause.kind === "CONSUMPTION";
        const risky = workshop || rl.condition === "MOUNTED" || rl.condition === "USED" || rl.condition === "DEFECTIVE";
        if (rl.disposition === "RESTOCK" && risky) {
          if (!r.approvedBy || !this.k.can("sales:return_approve")) {
            throw new ProductError("RETURN_NOT_ALLOWED", { message: "restocking used/mounted/workshop goods requires manager approval", details: { saleLineId: line.lineId, condition: rl.condition } });
          }
        }
        // historical amounts prorated on the returned quantity (exact, rounded once)
        const share = (amount: string) => divRound(parseScaled(amount, scale) * qty, sold, this.k.rounding);
        const net = share(line.net);
        const tax = share(line.tax);
        const gross = net + tax;
        let movementId: string | null = null;
        let locationId: string | null = null;
        if (rl.disposition !== "SCRAP" && (v.stockTracked || v.composition)) {
          let loc: Doc<Location>;
          if (rl.locationId) loc = await this.inventory.ledger.location(tx, sale.siteId, rl.locationId);
          else if (rl.disposition === "QUARANTINE") {
            const all = await this.k.store.all<Location>(COLLECTIONS.locations, [{ field: "siteId", op: "==", value: sale.siteId }], 5000);
            const q = all.find((x) => x.type === "QUARANTINE" && x.active);
            if (!q) throw new ProductError("INVALID_ARGUMENT", { message: "no quarantine location on site: pass locationId" });
            loc = await tx.require<Location>(COLLECTIONS.locations, q.id);
          } else {
            throw new ProductError("INVALID_ARGUMENT", { message: "locationId required for RESTOCK" });
          }
          if (rl.disposition === "RESTOCK" && !loc.sellable) throw new ProductError("INVALID_ARGUMENT", { message: "RESTOCK requires a sellable location" });
          if (rl.disposition === "QUARANTINE" && loc.sellable) throw new ProductError("INVALID_ARGUMENT", { message: "QUARANTINE requires a non-sellable location" });
          locationId = loc.id;
          const reason = rl.disposition === "RESTOCK" ? "RETURN_RESTOCK" : "RETURN_QUARANTINE";
          const leaves = [...(await stockNeeds((ids) => tx.getMany<Variant>(COLLECTIONS.variants, ids), v, qty))];
          for (const [leafId, leafQty] of leaves) {
            const cost = v.composition ? await this.inventory.ledger.costSnapshot(tx, sale.siteId, leafId) : line.unitCost;
            const mv = await this.inventory.ledger.move(tx, {
              siteId: sale.siteId,
              locationId: loc.id,
              variantId: leafId,
              lotId: rl.lotId ?? line.lotId ?? null,
              delta: leafQty,
              reason,
              originRef: { ...origin, lineId: `${i + 1}` },
              correlationId: returnId,
              unitCost: cost.amount === null ? { ...cost, quality: "MISSING" } : cost,
              ...(rl.serials ? { serials: rl.serials } : {}),
              note: rl.reason,
            });
            movementId = movementId ?? mv.movementId;
          }
        }
        line.returnedQuantity = formatQty(already + qty);
        out.push({
          lineId: `${i + 1}`,
          saleLineId: line.lineId,
          variantId: line.variantId,
          quantity: formatQty(qty),
          disposition: rl.disposition,
          condition: rl.condition,
          reason: rl.reason,
          unitPrice: line.unitPrice,
          net: formatScaledStr(net, scale),
          tax: formatScaledStr(tax, scale),
          gross: formatScaledStr(gross, scale),
          unitCost: line.unitCost,
          movementId,
          locationId,
        });
        tNet += net;
        tTax += tax;
        tGross += gross;
      }
      const fully = next.lines.every((l) => parseQty(l.returnedQuantity) >= parseQty(l.baseQuantity));
      next.state = fully ? "RETURNED" : "PARTIAL_RETURN";
      next.history.push({ at: tx.now, actorId: this.k.actorId, action: "RETURN", detail: returnId });
      tx.update(COLLECTIONS.sales, sale.id, next);
      const ret = tx.create(COLLECTIONS.returns, returnId, {
        id: returnId,
        dataSpaceId: this.k.ctx.dataSpaceId,
        saleId: sale.id,
        siteId: sale.siteId,
        currency: sale.currency,
        lines: out,
        totals: { net: formatScaledStr(tNet, scale), tax: formatScaledStr(tTax, scale), gross: formatScaledStr(tGross, scale) },
        ...(r.approvedBy ? { approvedBy: r.approvedBy } : {}),
        actorId: this.k.actorId,
        externalRefs: r.externalRefs,
        isDemo: this.k.demo,
      }) as ProductReturn;
      void site;
      this.k.emit(tx, { type: "ProductReturned", aggregateType: "ProductSale", aggregateId: sale.id, aggregateVersion: tx.versionOf(COLLECTIONS.sales, sale.id), siteId: sale.siteId, payload: { returnId, gross: ret.totals.gross, currency: sale.currency } });
      this.k.audit(tx, { action: "sale.return", target: { type: "ProductReturn", id: returnId }, after: { saleId: sale.id, lines: out.map((l) => ({ saleLineId: l.saleLineId, quantity: l.quantity, disposition: l.disposition })) }, ...(r.approvedBy ? { reason: `approved by ${r.approvedBy}` } : {}) });
      return ret;
    });
  }

  async getSale(id: string): Promise<ProductSale | null> {
    this.k.authorize("stock:read");
    const s = await this.k.store.get<ProductSale>(COLLECTIONS.sales, id);
    if (s) this.k.authorizeSite(s.siteId);
    return s;
  }

  async listSales(q: { siteId?: string; limit?: number; cursor?: string | null } = {}): Promise<Page<ProductSale>> {
    this.k.authorize("analytics:read", q.siteId ? { siteId: q.siteId } : {});
    return this.k.store.list<ProductSale>(COLLECTIONS.sales, { filters: q.siteId ? [{ field: "siteId", op: "==", value: q.siteId }] : [], orderBy: { field: "$id", direction: "desc" }, limit: q.limit ?? 50, cursor: q.cursor ?? null });
  }

  async listReturns(saleId: string): Promise<ProductReturn[]> {
    this.k.authorize("stock:read");
    return this.k.store.all<ProductReturn>(COLLECTIONS.returns, [{ field: "saleId", op: "==", value: saleId }], 1000);
  }

  // ------------------------------------------------------------------ reconciliation

  async openReconciliation(input: { kind: ReconciliationCase["kind"]; refs: Ref[]; detail: string }, opts: CommandOptions = {}): Promise<ReconciliationCase> {
    return this.k.command("sales.openReconciliation", opts.idempotencyKey, input, async (tx) => {
      const id = this.k.newId("rc");
      const rec = tx.create(COLLECTIONS.reconciliations, id, { id, dataSpaceId: this.k.ctx.dataSpaceId, state: "OPEN", kind: input.kind, refs: input.refs, detail: input.detail.slice(0, 500), openedBy: this.k.actorId }) as ReconciliationCase;
      this.k.emit(tx, { type: "ReconciliationCaseOpened", aggregateType: "ReconciliationCase", aggregateId: id, aggregateVersion: 1, payload: { kind: input.kind } });
      return rec;
    });
  }

  async resolveReconciliation(caseId: string, note: string, opts: CommandOptions = {}): Promise<ReconciliationCase> {
    this.k.authorize("sales:reconcile");
    return this.k.command("sales.resolveReconciliation", opts.idempotencyKey, { caseId, note }, async (tx) => {
      const c = await tx.require<ReconciliationCase>(COLLECTIONS.reconciliations, caseId, "reconciliation case");
      if (c.state === "RESOLVED") return c;
      this.k.audit(tx, { action: "reconciliation.resolve", target: { type: "ReconciliationCase", id: caseId }, reason: note });
      return tx.update(COLLECTIONS.reconciliations, caseId, { ...c, state: "RESOLVED" as const, resolution: { at: tx.now, actorId: this.k.actorId, note } });
    });
  }

  async listReconciliations(state: "OPEN" | "RESOLVED" = "OPEN"): Promise<ReconciliationCase[]> {
    this.k.authorize("sales:reconcile");
    return this.k.store.all<ReconciliationCase>(COLLECTIONS.reconciliations, [{ field: "state", op: "==", value: state }], 5000);
  }

  /** Read helper for apps: the quote a sale was committed against. */
  async quoteOf(sale: ProductSale): Promise<Quote | null> {
    return this.pricing.getQuote(sale.quoteId, sale.quoteVersion);
  }
}

function formatScaledStr(v: bigint, scale: number): string {
  const neg = v < 0n;
  const s = (neg ? -v : v).toString().padStart(scale + 1, "0");
  return `${neg ? "-" : ""}${scale ? `${s.slice(0, -scale)}.${s.slice(-scale)}` : s}`;
}

function bundleCost(parts: Array<{ qty: bigint; cost: UnitCostSnapshot }>, bundles: bigint, currency: string, scale: number): UnitCostSnapshot {
  if (!parts.length || parts.some((p) => p.cost.amount === null)) return { amount: null, currency, method: "HISTORICAL", quality: "MISSING" };
  let total = 0n;
  for (const p of parts) total += (parseScaled(p.cost.amount!, scale) * p.qty) / QTY_ONE;
  return { amount: formatScaledStr((total * QTY_ONE) / bundles, scale), currency, method: "HISTORICAL", quality: parts.every((p) => p.cost.quality === "KNOWN") ? "KNOWN" : "ESTIMATED" };
}
