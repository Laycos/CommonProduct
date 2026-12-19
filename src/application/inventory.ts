import { z } from "zod";
import type { CommandOptions, Page, Ref } from "../contracts/common.js";
import { ProductError } from "../contracts/errors.js";
import {
  AdjustSchema,
  ConsumeSchema,
  LineSchema,
  LocationInputSchema,
  ReceiveSchema,
  ReserveSchema,
  SiteInputSchema,
  type AdjustInput,
  type AvailabilityLine,
  type Consumption,
  type ConsumeInput,
  type InventoryBalance,
  type InventoryCount,
  type Location,
  type LocationInput,
  type Lot,
  type PurchaseOrder,
  type Receipt,
  type ReceiveInput,
  type Reservation,
  type ReserveInput,
  type Site,
  type SiteInput,
  type StockMovement,
  type Transfer,
  type UnitCostSnapshot,
} from "../contracts/inventory.js";
import type { Product, Variant } from "../contracts/product.js";
import { bundleAvailability } from "../domain/bundle.js";
import { formatQty, parseQty, parseScaled, qtyAdd, QTY_ONE } from "../domain/decimal.js";
import { isReceivable, isReservable } from "../domain/lifecycle.js";
import type { Kernel } from "../infrastructure/kernel.js";
import { COLLECTIONS, type Doc, type UnitOfWork } from "../infrastructure/store.js";
import { claimUnique } from "../infrastructure/unique.js";
import { parseInput } from "../infrastructure/validate.js";
import { balanceIdOf, Ledger, lotIdOf, stockNeeds } from "./ledger.js";
import { toBaseQuantity } from "./pricing.js";

function requireKey(opts: CommandOptions, what: string): string {
  if (!opts.idempotencyKey) throw new ProductError("INVALID_ARGUMENT", { message: `${what} requires an idempotencyKey` });
  return opts.idempotencyKey;
}

const zero = "0";

export class InventoryService {
  readonly ledger: Ledger;
  constructor(private readonly k: Kernel) {
    this.ledger = new Ledger(k);
  }

  // ------------------------------------------------------------------ sites & locations

  async createSite(input: SiteInput, opts: CommandOptions = {}): Promise<Site> {
    this.k.authorize("stock:adjust");
    const s = parseInput(SiteInputSchema, input, "site");
    this.k.currencies.scale(s.currency);
    return this.k.command("inventory.createSite", opts.idempotencyKey, input, async (tx) => {
      const id = this.k.newId("site");
      await claimUnique(tx, "SITE", s.code.toUpperCase(), id, "INVALID_ARGUMENT");
      const transitId = this.k.newId("loc");
      tx.create(COLLECTIONS.locations, transitId, { id: transitId, dataSpaceId: this.k.ctx.dataSpaceId, siteId: id, code: "TRANSIT", name: "In transit", type: "TRANSIT", sellable: false, channels: [], active: true });
      return tx.create(COLLECTIONS.sites, id, { ...s, id, dataSpaceId: this.k.ctx.dataSpaceId, transitLocationId: transitId }) as Site;
    });
  }

  async createLocation(input: LocationInput, opts: CommandOptions = {}): Promise<Location> {
    this.k.authorize("stock:adjust", { siteId: input.siteId });
    const l = parseInput(LocationInputSchema, input, "location");
    if (l.type === "TRANSIT") throw new ProductError("INVALID_ARGUMENT", { message: "transit locations are managed by the site" });
    const sellable = l.type === "QUARANTINE" || l.type === "DAMAGED" ? false : l.sellable ?? true;
    if ((l.type === "QUARANTINE" || l.type === "DAMAGED") && l.sellable) throw new ProductError("INVALID_ARGUMENT", { message: `${l.type} locations are never sellable` });
    return this.k.command("inventory.createLocation", opts.idempotencyKey, input, async (tx) => {
      await tx.require(COLLECTIONS.sites, l.siteId, "site");
      if (l.parentId) await this.ledger.location(tx, l.siteId, l.parentId);
      const id = this.k.newId("loc");
      await claimUnique(tx, "LOCATION", `${l.siteId}|${l.code.toUpperCase()}`, id, "INVALID_ARGUMENT");
      return tx.create(COLLECTIONS.locations, id, { ...l, id, dataSpaceId: this.k.ctx.dataSpaceId, sellable, active: true }) as Location;
    });
  }

  async listSites(): Promise<Site[]> {
    this.k.authorize("stock:read");
    const all = await this.k.store.all<Site>(COLLECTIONS.sites, [], 1000);
    return this.k.ctx.siteIds === "*" ? all : all.filter((s) => (this.k.ctx.siteIds as string[]).includes(s.id));
  }

  async listLocations(siteId: string): Promise<Location[]> {
    this.k.authorize("stock:read", { siteId });
    return this.k.store.all<Location>(COLLECTIONS.locations, [{ field: "siteId", op: "==", value: siteId }], 5000);
  }

  private async findLocationOfType(tx: UnitOfWork, siteId: string, type: Location["type"]): Promise<Doc<Location>> {
    const all = await this.k.store.all<Location>(COLLECTIONS.locations, [{ field: "siteId", op: "==", value: siteId }], 5000);
    const loc = all.filter((l) => l.type === type && l.active).sort((a, b) => (a.id < b.id ? -1 : 1))[0];
    if (!loc) throw new ProductError("INVALID_ARGUMENT", { message: `site ${siteId} has no ${type} location` });
    return tx.require<Location>(COLLECTIONS.locations, loc.id);
  }

  // ------------------------------------------------------------------ receiving

  /**
   * Goods receipt: preview with `dryRun`, then confirm. Lots/serials enforced
   * by variant tracking, quality hold via quarantine, partial and controlled
   * over-receipt against purchase orders.
   */
  async receive(input: ReceiveInput, opts: CommandOptions & { dryRun?: boolean } = {}): Promise<Receipt> {
    this.k.authorize("stock:receive", { siteId: input.siteId });
    const r = parseInput(ReceiveSchema, input, "receipt");
    if (!opts.dryRun) requireKey(opts, "receive");
    const run = async (tx: UnitOfWork) => {
      const site = await this.ledger.site(tx, r.siteId);
      const mainLoc = await this.ledger.location(tx, r.siteId, r.locationId);
      if (mainLoc.type === "TRANSIT") throw new ProductError("INVALID_ARGUMENT", { message: "cannot receive into transit" });
      const costScale = this.ledger.costScale(site.currency);
      let po: Doc<PurchaseOrder> | null = null;
      if (r.purchaseOrderId) {
        po = await tx.require<PurchaseOrder>(COLLECTIONS.purchaseOrders, r.purchaseOrderId, "purchase order");
        if (po.siteId !== r.siteId) throw new ProductError("INVALID_ARGUMENT", { message: "purchase order belongs to another site" });
        if (po.state !== "APPROVED" && po.state !== "PARTIAL") throw new ProductError("PO_STATE_INVALID", { details: { state: po.state } });
        if (po.currency !== site.currency) throw new ProductError("CURRENCY_MISMATCH");
      }
      const receiptId = this.k.newId("rcp");
      const correlationId = this.k.ctx.traceId ?? receiptId;
      const lines: Receipt["lines"] = [];
      const poLines = po ? po.lines.map((l) => ({ ...l })) : [];
      for (const [i, l] of r.lines.entries()) {
        const lineId = l.lineId ?? `R${i + 1}`;
        const variant = await tx.require<Variant>(COLLECTIONS.variants, l.variantId, "variant");
        const product = await tx.require<Product>(COLLECTIONS.products, variant.productId, "product");
        if (!variant.stockTracked) throw new ProductError("INVALID_ARGUMENT", { message: `${variant.sku}: services/untracked items are not received into stock` });
        if (!isReceivable(product.state)) throw new ProductError("PRODUCT_NOT_SELLABLE", { message: `${variant.sku} is ${product.state}`, details: { state: product.state } });
        const baseQty = toBaseQuantity(variant, l.quantity, l.unit);
        let lotId: string | null = null;
        if (variant.tracking === "LOT") {
          if (!l.lot) throw new ProductError("LOT_REQUIRED", { details: { variantId: variant.id, sku: variant.sku } });
          lotId = lotIdOf(variant.id, l.lot.lotCode);
          const lot = await tx.get<Lot>(COLLECTIONS.lots, lotId);
          if (!lot) {
            tx.create(COLLECTIONS.lots, lotId, {
              id: lotId,
              dataSpaceId: this.k.ctx.dataSpaceId,
              variantId: variant.id,
              lotCode: l.lot.lotCode.trim(),
              ...(l.lot.expiryDate ? { expiryDate: l.lot.expiryDate } : {}),
              ...(l.lot.manufactureDate ? { manufactureDate: l.lot.manufactureDate } : {}),
              ...(l.lot.codes ? { codes: l.lot.codes } : {}),
              ...(r.supplierId ? { supplierId: r.supplierId } : {}),
              quality: "OK",
            });
          } else if (l.lot.expiryDate && lot.expiryDate && lot.expiryDate !== l.lot.expiryDate) {
            throw new ProductError("INVALID_ARGUMENT", { message: `lot ${l.lot.lotCode} already registered with another expiry date` });
          }
        } else if (l.lot) {
          throw new ProductError("INVALID_ARGUMENT", { message: `${variant.sku} is not lot-tracked` });
        }
        if (po) {
          const pl = poLines.find((x) => (l.purchaseOrderLineId ? x.lineId === l.purchaseOrderLineId : x.variantId === variant.id && parseQty(x.received) < parseQty(x.quantity))) ?? poLines.find((x) => x.variantId === variant.id);
          if (!pl) throw new ProductError("INVALID_ARGUMENT", { message: `${variant.sku} is not on purchase order` });
          const after = parseQty(pl.received) + baseQty;
          const tolerance = (parseQty(pl.quantity) * parseScaled(po.overReceiptTolerancePercent, 4)) / 1_000_000n;
          if (after > parseQty(pl.quantity) + tolerance) {
            if (!r.allowOverReceipt || !this.k.can("procurement:approve")) throw new ProductError("OVER_RECEIPT_NOT_ALLOWED", { details: { lineId: pl.lineId, ordered: pl.quantity, receiving: formatQty(after) } });
          }
          pl.received = formatQty(after);
        }
        const loc = l.quarantine && mainLoc.type !== "QUARANTINE" ? await this.findLocationOfType(tx, r.siteId, "QUARANTINE") : mainLoc;
        const unitCost: UnitCostSnapshot = l.unitCost !== undefined
          ? { amount: formatCost(parseScaled(l.unitCost, costScale, "unitCost"), costScale), currency: site.currency, method: "RECEIPT_PRICE", quality: "KNOWN" }
          : { amount: null, currency: site.currency, method: "RECEIPT_PRICE", quality: "MISSING" };
        const mv = await this.ledger.move(tx, {
          siteId: r.siteId,
          locationId: loc.id,
          variantId: variant.id,
          lotId,
          delta: baseQty,
          reason: "RECEIPT",
          originRef: { type: "Receipt", id: receiptId, lineId },
          correlationId,
          unitCost,
          ...(l.serials ? { serials: l.serials } : {}),
          ...(r.note ? { note: r.note } : {}),
        });
        lines.push({ lineId, variantId: variant.id, quantity: l.quantity, baseQuantity: formatQty(baseQty), unitCost: unitCost.amount, lotId, ...(l.serials ? { serials: l.serials } : {}), movementId: mv.movementId, locationId: loc.id });
      }
      if (po) {
        const complete = poLines.every((x) => parseQty(x.received) >= parseQty(x.quantity));
        tx.update(COLLECTIONS.purchaseOrders, po.id, { ...po, lines: poLines, state: complete ? "RECEIVED" : "PARTIAL", history: [...po.history, { at: tx.now, actorId: this.k.actorId, action: "RECEIVED", detail: receiptId }] });
      }
      const receipt = tx.create(COLLECTIONS.receipts, receiptId, {
        id: receiptId,
        dataSpaceId: this.k.ctx.dataSpaceId,
        receiptRef: r.receiptRef,
        siteId: r.siteId,
        locationId: r.locationId,
        ...(r.supplierId ? { supplierId: r.supplierId } : {}),
        ...(r.purchaseOrderId ? { purchaseOrderId: r.purchaseOrderId } : {}),
        lines,
        actorId: this.k.actorId,
        receivedAt: tx.now,
        isDemo: this.k.demo,
      }) as Receipt;
      this.k.emit(tx, { type: "InventoryReceived", aggregateType: "Receipt", aggregateId: receiptId, aggregateVersion: 1, siteId: r.siteId, locationId: r.locationId, correlationId, payload: { receiptRef: r.receiptRef, lines: lines.map((x) => ({ variantId: x.variantId, quantity: x.baseQuantity })) } });
      this.k.audit(tx, { action: "stock.receive", target: { type: "Receipt", id: receiptId }, after: { receiptRef: r.receiptRef, lines: lines.length, supplierId: r.supplierId } });
      return receipt;
    };
    if (opts.dryRun) {
      // full validation + computation, nothing committed
      const tx = new (await import("../infrastructure/store.js")).UnitOfWork(this.k.store);
      return run(tx);
    }
    return this.k.command("inventory.receive", opts.idempotencyKey, input, run);
  }

  // ------------------------------------------------------------------ adjustments

  async adjust(input: AdjustInput, opts: CommandOptions = {}): Promise<StockMovement> {
    this.k.authorize("stock:adjust", { siteId: input.siteId });
    const a = parseInput(AdjustSchema, input, "adjustment");
    requireKey(opts, "adjust");
    return this.k.command("inventory.adjust", opts.idempotencyKey, input, async (tx) => {
      const site = await this.ledger.site(tx, a.siteId);
      const variant = await tx.require<Variant>(COLLECTIONS.variants, a.variantId, "variant");
      const delta = parseQty(a.delta, variant.unit.precision, "delta");
      if (delta === 0n) throw new ProductError("INVALID_ARGUMENT", { message: "delta must not be zero" });
      if (variant.tracking === "LOT" && !a.lotId) throw new ProductError("LOT_REQUIRED");
      const costScale = this.ledger.costScale(site.currency);
      const mv = await this.ledger.move(tx, {
        siteId: a.siteId,
        locationId: a.locationId,
        variantId: a.variantId,
        lotId: a.lotId ?? null,
        delta,
        reason: a.reason,
        originRef: { type: "Adjustment", id: this.k.newId("adj") },
        correlationId: this.k.ctx.traceId ?? this.k.newId("cor"),
        note: a.note,
        allowNegative: this.k.policies.allowNegativeStockAdjustments,
        ...(a.unitCost !== undefined && delta > 0n ? { unitCost: { amount: formatCost(parseScaled(a.unitCost, costScale), costScale), currency: site.currency, method: "RECEIPT_PRICE" as const, quality: "KNOWN" as const } } : {}),
      });
      this.k.audit(tx, { action: "stock.adjust", target: { type: "StockMovement", id: mv.movementId }, after: { variantId: a.variantId, delta: a.delta, reason: a.reason }, reason: a.note });
      return mv;
    });
  }

  /** Moves goods between locations of a site (e.g. quarantine → shelf after QC). */
  async relocate(input: { siteId: string; fromLocationId: string; toLocationId: string; variantId: string; lotId?: string; quantity: string; serials?: string[]; note: string }, opts: CommandOptions = {}): Promise<{ out: StockMovement; in: StockMovement }> {
    this.k.authorize("stock:adjust", { siteId: input.siteId });
    requireKey(opts, "relocate");
    if (!input.note || input.note.trim().length < 3) throw new ProductError("INVALID_ARGUMENT", { message: "note required" });
    return this.k.command("inventory.relocate", opts.idempotencyKey, input, async (tx) => {
      const variant = await tx.require<Variant>(COLLECTIONS.variants, input.variantId, "variant");
      const q = parseQty(input.quantity, variant.unit.precision);
      const correlationId = this.k.newId("cor");
      const cost = await this.ledger.costSnapshot(tx, input.siteId, input.variantId);
      const base = { siteId: input.siteId, variantId: input.variantId, lotId: input.lotId ?? null, reason: "QUALITY_MOVE" as const, originRef: { type: "Relocation", id: correlationId }, correlationId, note: input.note, ...(input.serials ? { serials: input.serials } : {}) };
      const out = await this.ledger.move(tx, { ...base, locationId: input.fromLocationId, delta: -q });
      const inn = await this.ledger.move(tx, { ...base, locationId: input.toLocationId, delta: q, unitCost: cost });
      return { out, in: inn };
    });
  }

  // ------------------------------------------------------------------ availability

  /**
   * Availability lookup. Never a guarantee (use reserve). Per site only — no
   * implicit aggregation of all stores; alternatives are listed separately.
   */
  async checkAvailability(q: { siteId: string; lines: Array<{ variantId: string; quantity?: string }>; locationId?: string; channel?: string; includeAlternatives?: boolean }): Promise<AvailabilityLine[]> {
    this.k.authorize("stock:read", { siteId: q.siteId });
    const out: AvailabilityLine[] = [];
    const variants = await this.k.store.getMany<Variant>(COLLECTIONS.variants, q.lines.map((l) => l.variantId));
    const perSite = async (siteId: string, variantId: string) => {
      const bals = await this.k.store.all<InventoryBalance>(COLLECTIONS.balances, [{ field: "variantId", op: "==", value: variantId }, { field: "siteId", op: "==", value: siteId }], 5000);
      const lots = await this.k.store.getMany<Lot>(COLLECTIONS.lots, bals.map((b) => b.lotId).filter((x): x is string => !!x));
      const locs = await this.k.store.getMany<Location>(COLLECTIONS.locations, bals.map((b) => b.locationId));
      const today = this.k.nowIso().slice(0, 10);
      let onHand = 0n;
      let reserved = 0n;
      let available = 0n;
      let nonSellable = 0n;
      const byLocation: AvailabilityLine["byLocation"] = [];
      for (const b of bals) {
        if (q.locationId && b.locationId !== q.locationId) continue;
        const lot = b.lotId ? lots.get(b.lotId) : undefined;
        const loc = locs.get(b.locationId);
        const lotOk = !lot || (lot.quality === "OK" && !(lot.expiryDate && lot.expiryDate < today));
        const channelOk = !q.channel || !loc?.channels.length || loc.channels.includes(q.channel);
        const sellable = b.sellable && !!loc?.sellable && lotOk && channelOk;
        const oh = parseQty(b.onHand);
        const rs = parseQty(b.reserved);
        onHand += oh;
        reserved += rs;
        if (sellable) available += oh - rs > 0n ? oh - rs : 0n;
        else nonSellable += oh;
        byLocation.push({ locationId: b.locationId, lotId: b.lotId, onHand: b.onHand, reserved: b.reserved, available: formatQty(sellable ? oh - rs : 0n), sellable, ...(lot?.expiryDate ? { expiryDate: lot.expiryDate } : {}) });
      }
      return { onHand, reserved, available, nonSellable, byLocation };
    };
    for (const l of q.lines) {
      const v = variants.get(l.variantId);
      if (!v) throw new ProductError("NOT_FOUND", { message: `variant ${l.variantId} not found` });
      let line: AvailabilityLine;
      if (v.composition) {
        const per = await stockNeeds((ids) => this.k.store.getMany<Variant>(COLLECTIONS.variants, ids), v, QTY_ONE);
        const avail = new Map<string, bigint>();
        for (const id of per.keys()) avail.set(id, (await perSite(q.siteId, id)).available);
        const a = bundleAvailability(per, avail);
        line = { variantId: v.id, siteId: q.siteId, onHand: a, reserved: zero, available: a, nonSellable: zero, byLocation: [], computedFromComponents: true, guaranteed: false };
      } else if (!v.stockTracked) {
        line = { variantId: v.id, siteId: q.siteId, onHand: zero, reserved: zero, available: zero, nonSellable: zero, byLocation: [], guaranteed: false };
        (line as AvailabilityLine & { notStocked: boolean }).notStocked = true;
      } else {
        const s = await perSite(q.siteId, v.id);
        line = { variantId: v.id, siteId: q.siteId, onHand: formatQty(s.onHand), reserved: formatQty(s.reserved), available: formatQty(s.available), nonSellable: formatQty(s.nonSellable), byLocation: s.byLocation, guaranteed: false };
      }
      if (l.quantity) {
        line.requested = l.quantity;
        line.sufficient = !v.stockTracked && !v.composition ? true : parseQty(line.available) >= parseQty(l.quantity);
        if (!line.sufficient) {
          const pos = await this.k.store.all<PurchaseOrder>(COLLECTIONS.purchaseOrders, [{ field: "siteId", op: "==", value: q.siteId }], 2000);
          let incoming = 0n;
          for (const po of pos.filter((p) => p.state === "APPROVED" || p.state === "PARTIAL")) {
            for (const pl of po.lines.filter((x) => x.variantId === v.id)) incoming += parseQty(pl.quantity) - parseQty(pl.received);
          }
          line.incomingFromPurchaseOrders = formatQty(incoming > 0n ? incoming : 0n);
          if (q.includeAlternatives && v.stockTracked && !v.composition) {
            const sites = await this.listSites();
            line.alternatives = [];
            for (const s of sites.filter((x) => x.id !== q.siteId)) {
              const a = await perSite(s.id, v.id);
              if (a.available > 0n) line.alternatives.push({ siteId: s.id, available: formatQty(a.available) });
            }
          }
        }
      }
      out.push(line);
    }
    return out;
  }

  // ------------------------------------------------------------------ reservations

  /** Reserves stock atomically for all lines or none. Idempotent per key. */
  async reserve(input: ReserveInput, opts: CommandOptions = {}): Promise<Reservation> {
    this.k.authorize("stock:reserve", { siteId: input.siteId });
    requireKey(opts, "reserve");
    const r = parseInput(ReserveSchema, input, "reservation");
    return this.k.command("inventory.reserve", opts.idempotencyKey, input, async (tx) => this.reserveInTx(tx, r));
  }

  async reserveInTx(tx: UnitOfWork, r: z.infer<typeof ReserveSchema>): Promise<Doc<Reservation>> {
    await this.ledger.site(tx, r.siteId);
    const id = this.k.newId("rsv");
    const correlationId = this.k.ctx.traceId ?? id;
    const lines: Reservation["lines"] = [];
    const allocations: Reservation["allocations"] = [];
    for (const [i, l] of r.lines.entries()) {
      const lineId = l.lineId ?? `L${i + 1}`;
      if (lines.some((x) => x.lineId === lineId)) throw new ProductError("INVALID_ARGUMENT", { message: `duplicate lineId ${lineId}` });
      const v = await tx.require<Variant>(COLLECTIONS.variants, l.variantId, "variant");
      const p = await tx.require<Product>(COLLECTIONS.products, v.productId, "product");
      if (!isReservable(p.state) || !v.active) throw new ProductError("PRODUCT_NOT_SELLABLE", { details: { variantId: v.id, state: p.state } });
      const qty = parseQty(l.quantity, v.unit.precision);
      if (v.composition) {
        const per = await stockNeeds((ids) => tx.getMany<Variant>(COLLECTIONS.variants, ids), v, QTY_ONE);
        lines.push({ lineId, variantId: v.id, quantity: l.quantity, consumed: zero, released: zero, kind: "BUNDLE", perUnit: [...per].map(([variantId, q]) => ({ variantId, quantity: formatQty(q) })) });
        for (const [compId, perQty] of per) {
          const need = (perQty * qty) / QTY_ONE;
          for (const a of await this.ledger.allocate(tx, { siteId: r.siteId, variantId: compId, quantity: need, locationId: l.locationId, channel: r.channel })) {
            await this.ledger.reserveOn(tx, a.balance.id, a.take, correlationId);
            allocations.push({ allocationId: `${lineId}.${allocations.length + 1}`, lineId, variantId: compId, siteId: r.siteId, locationId: a.balance.locationId, lotId: a.balance.lotId, balanceId: a.balance.id, quantity: formatQty(a.take), consumed: zero, released: zero });
          }
        }
      } else if (!v.stockTracked) {
        lines.push({ lineId, variantId: v.id, quantity: l.quantity, consumed: zero, released: zero, kind: "UNTRACKED" });
      } else {
        lines.push({ lineId, variantId: v.id, quantity: l.quantity, consumed: zero, released: zero, kind: "STOCK" });
        for (const a of await this.ledger.allocate(tx, { siteId: r.siteId, variantId: v.id, quantity: qty, locationId: l.locationId, lotId: l.lotId, channel: r.channel })) {
          await this.ledger.reserveOn(tx, a.balance.id, a.take, correlationId);
          allocations.push({ allocationId: `${lineId}.${allocations.length + 1}`, lineId, variantId: v.id, siteId: r.siteId, locationId: a.balance.locationId, lotId: a.balance.lotId, balanceId: a.balance.id, quantity: formatQty(a.take), consumed: zero, released: zero });
        }
      }
    }
    const expiresAt = r.ttlSeconds === null ? null : new Date(Date.parse(tx.now) + r.ttlSeconds * 1000).toISOString();
    const rec = tx.create(COLLECTIONS.reservations, id, {
      id,
      dataSpaceId: this.k.ctx.dataSpaceId,
      ownerRef: r.ownerRef,
      state: "ACTIVE",
      expiresAt,
      siteId: r.siteId,
      lines,
      allocations,
      createdBy: this.k.actorId,
      history: [{ at: tx.now, actorId: this.k.actorId, action: "RESERVED" }],
    }) as Doc<Reservation>;
    this.k.emit(tx, { type: "ReservationChanged", aggregateType: "Reservation", aggregateId: id, aggregateVersion: 1, siteId: r.siteId, correlationId, payload: { state: "ACTIVE", ownerRef: r.ownerRef, expiresAt } });
    return rec;
  }

  private assertUsable(rsv: Reservation, now: string): void {
    if (rsv.state !== "ACTIVE" && rsv.state !== "PARTIALLY_CONSUMED") throw new ProductError("RESERVATION_NOT_ACTIVE", { details: { reservationId: rsv.id, state: rsv.state } });
    if (rsv.expiresAt && rsv.expiresAt < now) throw new ProductError("RESERVED_EXPIRED", { details: { reservationId: rsv.id, expiresAt: rsv.expiresAt } });
  }

  /**
   * Consumes reserved quantities: ONE physical exit movement per allocation
   * consumed. Returns the movements and per-line cost snapshots.
   */
  async consumeInTx(
    tx: UnitOfWork,
    rsv: Doc<Reservation>,
    lines: Array<{ lineId: string; quantity: string; serials?: string[] | undefined }>,
    reason: "CONSUMPTION" | "SALE",
    originRef: Ref,
  ): Promise<{ reservation: Doc<Reservation>; perLine: Map<string, { movementIds: string[]; unitCost: UnitCostSnapshot; quantity: string }> }> {
    this.assertUsable(rsv, tx.now);
    const site = await tx.require<Site>(COLLECTIONS.sites, rsv.siteId, "site");
    const costScale = this.ledger.costScale(site.currency);
    const next: Reservation = JSON.parse(JSON.stringify(rsv));
    const perLine = new Map<string, { movementIds: string[]; unitCost: UnitCostSnapshot; quantity: string }>();
    const correlationId = this.k.ctx.traceId ?? this.k.newId("cor");
    for (const req of lines) {
      const line = next.lines.find((x) => x.lineId === req.lineId);
      if (!line) throw new ProductError("NOT_FOUND", { message: `reservation line ${req.lineId} not found` });
      const v = await tx.require<Variant>(COLLECTIONS.variants, line.variantId, "variant");
      const q = parseQty(req.quantity, v.unit.precision);
      const remaining = parseQty(line.quantity) - parseQty(line.consumed) - parseQty(line.released);
      if (q > remaining) throw new ProductError("INVALID_ARGUMENT", { message: `line ${req.lineId}: only ${formatQty(remaining)} left to consume`, details: { lineId: req.lineId } });
      const movementIds: string[] = [];
      const costs: Array<{ qty: bigint; cost: UnitCostSnapshot }> = [];
      if (line.kind !== "UNTRACKED") {
        const needs = line.kind === "BUNDLE" ? (line.perUnit ?? []).map((p) => ({ variantId: p.variantId, need: (parseQty(p.quantity) * q) / QTY_ONE })) : [{ variantId: line.variantId, need: q }];
        let serialPool = [...(req.serials ?? [])];
        for (const n of needs) {
          let need = n.need;
          for (const a of next.allocations.filter((x) => x.lineId === line.lineId && x.variantId === n.variantId)) {
            if (need <= 0n) break;
            const left = parseQty(a.quantity) - parseQty(a.consumed) - parseQty(a.released);
            if (left <= 0n) continue;
            const take = left < need ? left : need;
            const compVariant = await tx.require<Variant>(COLLECTIONS.variants, a.variantId, "variant");
            let serials: string[] | undefined;
            if (compVariant.tracking === "SERIAL") {
              const count = Number(take / QTY_ONE);
              serials = serialPool.slice(0, count);
              serialPool = serialPool.slice(count);
            }
            const mv = await this.ledger.move(tx, {
              siteId: a.siteId,
              locationId: a.locationId,
              variantId: a.variantId,
              lotId: a.lotId,
              delta: -take,
              reserveDelta: -take,
              reason,
              originRef: { ...originRef, lineId: line.lineId },
              correlationId,
              ...(serials ? { serials } : {}),
            });
            movementIds.push(mv.movementId);
            costs.push({ qty: take, cost: mv.unitCost });
            a.consumed = formatQty(parseQty(a.consumed) + take);
            need -= take;
          }
          if (need > 0n) throw new ProductError("INSUFFICIENT_STOCK", { message: "reservation allocations exhausted", details: { lineId: line.lineId } });
        }
      }
      line.consumed = formatQty(parseQty(line.consumed) + q);
      const lineCost = line.kind === "BUNDLE" ? bundleUnitCost(costs, q, site.currency, costScale) : Ledger.aggregateCost(costs, site.currency, costScale);
      perLine.set(line.lineId, { movementIds, unitCost: line.kind === "UNTRACKED" ? { amount: null, currency: site.currency, method: "HISTORICAL", quality: "MISSING" } : lineCost, quantity: req.quantity });
    }
    const done = next.lines.every((l) => parseQty(l.consumed) + parseQty(l.released) >= parseQty(l.quantity));
    next.state = done ? "CONSUMED" : "PARTIALLY_CONSUMED";
    next.history = [...next.history, { at: tx.now, actorId: this.k.actorId, action: reason === "SALE" ? "SOLD" : "CONSUMED", detail: lines.map((l) => `${l.lineId}:${l.quantity}`).join(",") }];
    const saved = tx.update(COLLECTIONS.reservations, rsv.id, next);
    this.k.emit(tx, { type: "ReservationChanged", aggregateType: "Reservation", aggregateId: rsv.id, aggregateVersion: tx.versionOf(COLLECTIONS.reservations, rsv.id), siteId: rsv.siteId, correlationId, payload: { state: next.state } });
    return { reservation: saved, perLine };
  }

  /** Workshop: physical consumption ("pose") of reserved parts — the single stock exit. */
  async consume(input: ConsumeInput, opts: CommandOptions = {}): Promise<Consumption> {
    this.k.authorize("stock:consume");
    requireKey(opts, "consume");
    const c = parseInput(ConsumeSchema, input, "consumption");
    return this.k.command("inventory.consume", opts.idempotencyKey, input, async (tx) => {
      const rsv = await tx.require<Reservation>(COLLECTIONS.reservations, c.reservationId, "reservation");
      this.k.authorizeSite(rsv.siteId);
      const id = this.k.newId("cns");
      const { perLine } = await this.consumeInTx(tx, rsv, c.lines, "CONSUMPTION", { type: "Consumption", id });
      const rec = tx.create(COLLECTIONS.consumptions, id, {
        id,
        dataSpaceId: this.k.ctx.dataSpaceId,
        reservationId: rsv.id,
        ownerRef: rsv.ownerRef,
        lines: [...perLine].map(([lineId, p]) => ({ lineId, variantId: rsv.lines.find((l) => l.lineId === lineId)!.variantId, quantity: p.quantity, movementIds: p.movementIds, linkedQuantity: zero, unitCost: p.unitCost })),
        links: [],
        occurredAt: c.occurredAt ?? tx.now,
        actorId: this.k.actorId,
        writeOffs: [],
      }) as Consumption;
      this.k.audit(tx, { action: "stock.consume", target: { type: "Consumption", id }, after: { reservationId: rsv.id, lines: c.lines } });
      return rec;
    });
  }

  /** Authorized variance: consumed but intentionally not invoiced (never silently lost). */
  async writeOffConsumption(consumptionId: string, lineId: string, quantity: string, reason: string, opts: CommandOptions = {}): Promise<Consumption> {
    this.k.authorize("sales:reconcile");
    if (reason.trim().length < 3) throw new ProductError("INVALID_ARGUMENT", { message: "reason required" });
    return this.k.command("inventory.writeOffConsumption", opts.idempotencyKey, { consumptionId, lineId, quantity, reason }, async (tx) => {
      const c = await tx.require<Consumption>(COLLECTIONS.consumptions, consumptionId, "consumption");
      const line = c.lines.find((l) => l.lineId === lineId);
      if (!line) throw new ProductError("NOT_FOUND");
      const already = c.writeOffs.filter((w) => w.consumptionLineId === lineId).reduce((s, w) => s + parseQty(w.quantity), 0n);
      if (parseQty(line.linkedQuantity) + already + parseQty(quantity) > parseQty(line.quantity)) throw new ProductError("CONSUMPTION_ALREADY_LINKED");
      this.k.audit(tx, { action: "consumption.writeoff", target: { type: "Consumption", id: consumptionId }, after: { lineId, quantity }, reason });
      return tx.update(COLLECTIONS.consumptions, consumptionId, { ...c, writeOffs: [...c.writeOffs, { consumptionLineId: lineId, quantity, reason, actorId: this.k.actorId, at: tx.now }] });
    });
  }

  async releaseInTx(tx: UnitOfWork, rsv: Doc<Reservation>, finalState: "RELEASED" | "EXPIRED", lineIds?: string[]): Promise<Doc<Reservation>> {
    if (rsv.state !== "ACTIVE" && rsv.state !== "PARTIALLY_CONSUMED") return rsv; // idempotent: never double-release
    const next: Reservation = JSON.parse(JSON.stringify(rsv));
    const correlationId = this.k.ctx.traceId ?? this.k.newId("cor");
    for (const line of next.lines.filter((l) => !lineIds || lineIds.includes(l.lineId))) {
      for (const a of next.allocations.filter((x) => x.lineId === line.lineId)) {
        const left = parseQty(a.quantity) - parseQty(a.consumed) - parseQty(a.released);
        if (left <= 0n) continue;
        await this.ledger.reserveOn(tx, a.balanceId, -left, correlationId);
        a.released = formatQty(parseQty(a.released) + left);
      }
      line.released = formatQty(parseQty(line.quantity) - parseQty(line.consumed));
    }
    const allClosed = next.lines.every((l) => parseQty(l.consumed) + parseQty(l.released) >= parseQty(l.quantity));
    const anyConsumed = next.lines.some((l) => parseQty(l.consumed) > 0n);
    next.state = allClosed ? (anyConsumed ? "CONSUMED" : finalState) : next.state;
    next.history = [...next.history, { at: tx.now, actorId: this.k.actorId, action: finalState }];
    const saved = tx.update(COLLECTIONS.reservations, rsv.id, next);
    this.k.emit(tx, { type: "ReservationChanged", aggregateType: "Reservation", aggregateId: rsv.id, aggregateVersion: tx.versionOf(COLLECTIONS.reservations, rsv.id), siteId: rsv.siteId, correlationId, payload: { state: next.state } });
    return saved;
  }

  async release(reservationId: string, opts: CommandOptions & { lineIds?: string[] } = {}): Promise<Reservation> {
    this.k.authorize("stock:reserve");
    return this.k.command("inventory.release", opts.idempotencyKey, { reservationId, lineIds: opts.lineIds }, async (tx) => {
      const rsv = await tx.require<Reservation>(COLLECTIONS.reservations, reservationId, "reservation");
      this.k.authorizeSite(rsv.siteId);
      return this.releaseInTx(tx, rsv, "RELEASED", opts.lineIds);
    });
  }

  /** Server-side sweeper: expires overdue reservations exactly once each. */
  async expireReservations(limit = 200): Promise<{ expired: string[] }> {
    this.k.authorize("stock:reserve");
    const now = this.k.nowIso();
    const active = [
      ...(await this.k.store.all<Reservation>(COLLECTIONS.reservations, [{ field: "state", op: "==", value: "ACTIVE" }], 20000)),
      ...(await this.k.store.all<Reservation>(COLLECTIONS.reservations, [{ field: "state", op: "==", value: "PARTIALLY_CONSUMED" }], 20000)),
    ].filter((r) => r.expiresAt && r.expiresAt < now);
    const expired: string[] = [];
    for (const r of active.slice(0, limit)) {
      await this.k.store.transact(async (tx) => {
        const cur = await tx.require<Reservation>(COLLECTIONS.reservations, r.id);
        if (cur.expiresAt && cur.expiresAt < tx.now && (cur.state === "ACTIVE" || cur.state === "PARTIALLY_CONSUMED")) {
          await this.releaseInTx(tx, cur, "EXPIRED");
          expired.push(r.id);
        }
      }, { label: "reservation.expire" });
    }
    return { expired };
  }

  async getReservation(id: string): Promise<Reservation | null> {
    this.k.authorize("stock:read");
    return this.k.store.get<Reservation>(COLLECTIONS.reservations, id);
  }

  async getConsumption(id: string): Promise<Consumption | null> {
    this.k.authorize("stock:read");
    return this.k.store.get<Consumption>(COLLECTIONS.consumptions, id);
  }

  // ------------------------------------------------------------------ transfers

  async createTransfer(
    input: { fromSiteId: string; fromLocationId: string; toSiteId: string; toLocationId: string; lines: Array<z.input<typeof LineSchema>>; external?: boolean },
    opts: CommandOptions = {},
  ): Promise<Transfer> {
    this.k.authorize("stock:transfer", { siteId: input.fromSiteId });
    this.k.authorizeSite(input.toSiteId);
    const lines = input.lines.map((l) => parseInput(LineSchema, l, "transfer line"));
    return this.k.command("inventory.createTransfer", opts.idempotencyKey, input, async (tx) => {
      await this.ledger.location(tx, input.fromSiteId, input.fromLocationId);
      const to = await this.ledger.location(tx, input.toSiteId, input.toLocationId);
      if (to.type === "TRANSIT") throw new ProductError("INVALID_ARGUMENT", { message: "destination cannot be a transit location" });
      if (input.fromLocationId === input.toLocationId) throw new ProductError("INVALID_ARGUMENT", { message: "same location" });
      const id = this.k.newId("trf");
      const tl: Transfer["lines"] = [];
      for (const [i, l] of lines.entries()) {
        const v = await tx.require<Variant>(COLLECTIONS.variants, l.variantId, "variant");
        if (!v.stockTracked) throw new ProductError("INVALID_ARGUMENT", { message: `${v.sku} is not stock-tracked` });
        tl.push({ lineId: l.lineId ?? `T${i + 1}`, variantId: v.id, lotId: l.lotId ?? null, quantity: formatQty(parseQty(l.quantity, v.unit.precision)), shipped: zero, received: zero, lost: zero });
      }
      return tx.create(COLLECTIONS.transfers, id, {
        id,
        dataSpaceId: this.k.ctx.dataSpaceId,
        fromSiteId: input.fromSiteId,
        fromLocationId: input.fromLocationId,
        toSiteId: input.toSiteId,
        toLocationId: input.toLocationId,
        state: "DRAFT",
        lines: tl,
        shipments: [],
        history: [{ at: tx.now, actorId: this.k.actorId, action: "CREATED" }],
        external: input.external ?? false,
      }) as Transfer;
    });
  }

  /** Departure: stock leaves the source and sits in the source site's transit location (counted once). */
  async dispatchTransfer(transferId: string, opts: CommandOptions = {}): Promise<Transfer> {
    this.k.authorize("stock:transfer");
    requireKey(opts, "dispatchTransfer");
    return this.k.command("inventory.dispatchTransfer", opts.idempotencyKey, { transferId }, async (tx) => {
      const t = await tx.require<Transfer>(COLLECTIONS.transfers, transferId, "transfer");
      this.k.authorizeSite(t.fromSiteId);
      if (t.state !== "DRAFT") throw new ProductError("TRANSFER_STATE_INVALID", { details: { state: t.state } });
      const site = await tx.require<Site>(COLLECTIONS.sites, t.fromSiteId, "site");
      const next: Transfer = JSON.parse(JSON.stringify(t));
      for (const l of next.lines) {
        const allocs = await this.ledger.allocate(tx, { siteId: t.fromSiteId, variantId: l.variantId, quantity: parseQty(l.quantity), locationId: t.fromLocationId, lotId: l.lotId ?? undefined });
        for (const a of allocs) {
          const out = await this.ledger.move(tx, { siteId: t.fromSiteId, locationId: t.fromLocationId, variantId: l.variantId, lotId: a.balance.lotId, delta: -a.take, reason: "TRANSFER_OUT", originRef: { type: "Transfer", id: t.id, lineId: l.lineId }, correlationId: t.id });
          await this.ledger.move(tx, { siteId: t.fromSiteId, locationId: site.transitLocationId, variantId: l.variantId, lotId: a.balance.lotId, delta: a.take, reason: "TRANSFER_OUT", originRef: { type: "Transfer", id: t.id, lineId: l.lineId }, correlationId: t.id, unitCost: out.unitCost });
          next.shipments.push({ lineId: l.lineId, variantId: l.variantId, lotId: a.balance.lotId, quantity: formatQty(a.take), received: zero, lost: zero, unitCost: out.unitCost });
        }
        l.shipped = l.quantity;
      }
      next.state = "IN_TRANSIT";
      next.history.push({ at: tx.now, actorId: this.k.actorId, action: "DISPATCHED" });
      const saved = tx.update(COLLECTIONS.transfers, t.id, next);
      this.k.emit(tx, { type: "TransferChanged", aggregateType: "Transfer", aggregateId: t.id, aggregateVersion: tx.versionOf(COLLECTIONS.transfers, t.id), siteId: t.fromSiteId, payload: { state: next.state } });
      return saved;
    });
  }

  /** Partial or complete arrival at destination. */
  async receiveTransfer(transferId: string, lines: Array<{ lineId: string; quantity: string }>, opts: CommandOptions = {}): Promise<Transfer> {
    this.k.authorize("stock:transfer");
    requireKey(opts, "receiveTransfer");
    return this.k.command("inventory.receiveTransfer", opts.idempotencyKey, { transferId, lines }, async (tx) => {
      const t = await tx.require<Transfer>(COLLECTIONS.transfers, transferId, "transfer");
      this.k.authorizeSite(t.toSiteId);
      if (t.state !== "IN_TRANSIT" && t.state !== "PARTIALLY_RECEIVED") throw new ProductError("TRANSFER_STATE_INVALID", { details: { state: t.state } });
      const fromSite = await tx.require<Site>(COLLECTIONS.sites, t.fromSiteId, "site");
      const next: Transfer = JSON.parse(JSON.stringify(t));
      for (const req of lines) {
        const line = next.lines.find((l) => l.lineId === req.lineId);
        if (!line) throw new ProductError("NOT_FOUND", { message: `transfer line ${req.lineId}` });
        let q = parseQty(req.quantity);
        const open = parseQty(line.shipped) - parseQty(line.received) - parseQty(line.lost);
        if (q > open) throw new ProductError("INVALID_ARGUMENT", { message: `line ${req.lineId}: receiving more than in transit (${formatQty(open)})` });
        for (const s of next.shipments.filter((x) => x.lineId === line.lineId)) {
          if (q <= 0n) break;
          const left = parseQty(s.quantity) - parseQty(s.received) - parseQty(s.lost);
          if (left <= 0n) continue;
          const take = left < q ? left : q;
          await this.ledger.move(tx, { siteId: t.fromSiteId, locationId: fromSite.transitLocationId, variantId: s.variantId, lotId: s.lotId, delta: -take, reason: "TRANSFER_IN", originRef: { type: "Transfer", id: t.id, lineId: line.lineId }, correlationId: t.id });
          await this.ledger.move(tx, { siteId: t.toSiteId, locationId: t.toLocationId, variantId: s.variantId, lotId: s.lotId, delta: take, reason: "TRANSFER_IN", originRef: { type: "Transfer", id: t.id, lineId: line.lineId }, correlationId: t.id, unitCost: s.unitCost });
          s.received = formatQty(parseQty(s.received) + take);
          q -= take;
        }
        line.received = qtyAdd(line.received, req.quantity);
      }
      const complete = next.lines.every((l) => parseQty(l.received) + parseQty(l.lost) >= parseQty(l.shipped));
      next.state = complete ? "RECEIVED" : "PARTIALLY_RECEIVED";
      next.history.push({ at: tx.now, actorId: this.k.actorId, action: "RECEIVED", detail: lines.map((l) => `${l.lineId}:${l.quantity}`).join(",") });
      const saved = tx.update(COLLECTIONS.transfers, t.id, next);
      this.k.emit(tx, { type: "TransferChanged", aggregateType: "Transfer", aggregateId: t.id, aggregateVersion: tx.versionOf(COLLECTIONS.transfers, t.id), siteId: t.toSiteId, payload: { state: next.state } });
      return saved;
    });
  }

  /** Closes a transfer; whatever is still in transit is booked as a motivated loss. */
  async closeTransfer(transferId: string, reason: string, opts: CommandOptions = {}): Promise<Transfer> {
    this.k.authorize("stock:adjust");
    if (reason.trim().length < 3) throw new ProductError("INVALID_ARGUMENT", { message: "reason required" });
    return this.k.command("inventory.closeTransfer", opts.idempotencyKey, { transferId, reason }, async (tx) => {
      const t = await tx.require<Transfer>(COLLECTIONS.transfers, transferId, "transfer");
      if (t.state === "DRAFT") {
        const next = { ...t, state: "CANCELLED" as const, history: [...t.history, { at: tx.now, actorId: this.k.actorId, action: "CANCELLED", detail: reason }] };
        return tx.update(COLLECTIONS.transfers, t.id, next);
      }
      if (t.state !== "IN_TRANSIT" && t.state !== "PARTIALLY_RECEIVED") throw new ProductError("TRANSFER_STATE_INVALID", { details: { state: t.state } });
      const fromSite = await tx.require<Site>(COLLECTIONS.sites, t.fromSiteId, "site");
      const next: Transfer = JSON.parse(JSON.stringify(t));
      let lostAny = false;
      for (const s of next.shipments) {
        const left = parseQty(s.quantity) - parseQty(s.received) - parseQty(s.lost);
        if (left <= 0n) continue;
        await this.ledger.move(tx, { siteId: t.fromSiteId, locationId: fromSite.transitLocationId, variantId: s.variantId, lotId: s.lotId, delta: -left, reason: "TRANSFER_LOSS", originRef: { type: "Transfer", id: t.id, lineId: s.lineId }, correlationId: t.id, note: reason });
        s.lost = formatQty(parseQty(s.lost) + left);
        const line = next.lines.find((l) => l.lineId === s.lineId)!;
        line.lost = formatQty(parseQty(line.lost) + left);
        lostAny = true;
      }
      next.state = lostAny ? "CLOSED_WITH_DISCREPANCY" : "RECEIVED";
      next.history.push({ at: tx.now, actorId: this.k.actorId, action: "CLOSED", detail: reason });
      this.k.audit(tx, { action: "transfer.close", target: { type: "Transfer", id: t.id }, after: { state: next.state }, reason });
      return tx.update(COLLECTIONS.transfers, t.id, next);
    });
  }

  async getTransfer(id: string): Promise<Transfer | null> {
    this.k.authorize("stock:read");
    return this.k.store.get<Transfer>(COLLECTIONS.transfers, id);
  }

  // ------------------------------------------------------------------ inventory counts

  async openCount(input: { siteId: string; locationId: string; blind?: boolean; variantIds?: string[] }, opts: CommandOptions = {}): Promise<InventoryCount> {
    this.k.authorize("stock:count", { siteId: input.siteId });
    return this.k.command("inventory.openCount", opts.idempotencyKey, input, async (tx) => {
      await this.ledger.location(tx, input.siteId, input.locationId);
      const bals = (await this.k.store.all<InventoryBalance>(COLLECTIONS.balances, [{ field: "locationId", op: "==", value: input.locationId }], 20000)).filter(
        (b) => !input.variantIds || input.variantIds.includes(b.variantId),
      );
      const id = this.k.newId("cnt");
      return tx.create(COLLECTIONS.counts, id, {
        id,
        dataSpaceId: this.k.ctx.dataSpaceId,
        siteId: input.siteId,
        locationId: input.locationId,
        blind: input.blind ?? false,
        state: "OPEN",
        snapshot: bals.map((b) => ({ balanceId: b.id, variantId: b.variantId, lotId: b.lotId, expected: b.onHand, balanceVersion: b.movementCount })),
        counted: [],
        ...(input.variantIds ? { scope: input.variantIds } : {}),
        history: [{ at: tx.now, actorId: this.k.actorId, action: "OPENED" }],
      }) as InventoryCount;
    });
  }

  /** Records counted quantities ("ADD" per scan: two scans = two units; "SET" for typed totals). */
  async recordCount(countId: string, entry: { variantId: string; lotId?: string; quantity: string; mode?: "ADD" | "SET" }, opts: CommandOptions = {}): Promise<InventoryCount> {
    this.k.authorize("stock:count");
    return this.k.command("inventory.recordCount", opts.idempotencyKey, { countId, entry }, async (tx) => {
      const c = await tx.require<InventoryCount>(COLLECTIONS.counts, countId, "count");
      this.k.authorizeSite(c.siteId);
      if (c.state !== "OPEN") throw new ProductError("COUNT_STATE_INVALID", { details: { state: c.state } });
      const scope = (c as InventoryCount & { scope?: string[] }).scope;
      if (scope && !scope.includes(entry.variantId)) throw new ProductError("INVALID_ARGUMENT", { message: "variant outside the count scope" });
      const v = await tx.require<Variant>(COLLECTIONS.variants, entry.variantId, "variant");
      const q = parseQty(entry.quantity, v.unit.precision);
      if (q < 0n) throw new ProductError("INVALID_ARGUMENT");
      const lotId = entry.lotId ?? null;
      const counted = [...c.counted];
      const i = counted.findIndex((x) => x.variantId === entry.variantId && x.lotId === lotId);
      const prev = i >= 0 ? counted[i]! : { variantId: entry.variantId, lotId, quantity: zero, scans: 0, lastAt: tx.now, actorId: this.k.actorId };
      const quantity = (entry.mode ?? "ADD") === "ADD" ? formatQty(parseQty(prev.quantity) + q) : formatQty(q);
      const rec = { ...prev, quantity, scans: prev.scans + 1, lastAt: tx.now, actorId: this.k.actorId };
      if (i >= 0) counted[i] = rec;
      else counted.push(rec);
      return tx.update(COLLECTIONS.counts, countId, { ...c, counted });
    });
  }

  async submitCount(countId: string, opts: CommandOptions = {}): Promise<InventoryCount> {
    this.k.authorize("stock:count");
    return this.k.command("inventory.submitCount", opts.idempotencyKey, { countId }, async (tx) => {
      const c = await tx.require<InventoryCount>(COLLECTIONS.counts, countId, "count");
      if (c.state !== "OPEN") throw new ProductError("COUNT_STATE_INVALID", { details: { state: c.state } });
      const keys = new Map<string, { variantId: string; lotId: string | null }>();
      for (const s of c.snapshot) keys.set(`${s.variantId}|${s.lotId}`, { variantId: s.variantId, lotId: s.lotId });
      for (const x of c.counted) keys.set(`${x.variantId}|${x.lotId}`, { variantId: x.variantId, lotId: x.lotId });
      const review: NonNullable<InventoryCount["review"]> = [];
      for (const { variantId, lotId } of keys.values()) {
        const snap = c.snapshot.find((s) => s.variantId === variantId && s.lotId === lotId);
        const counted = c.counted.find((x) => x.variantId === variantId && x.lotId === lotId)?.quantity ?? zero;
        const expected = snap?.expected ?? zero;
        const bal = await tx.get<InventoryBalance>(COLLECTIONS.balances, balanceIdOf(c.siteId, c.locationId, variantId, lotId));
        const moved = (bal?.movementCount ?? 0) !== (snap?.balanceVersion ?? 0);
        review.push({ variantId, lotId, expected, counted, variance: formatQty(parseQty(counted) - parseQty(expected)), movedDuringCount: moved });
      }
      return tx.update(COLLECTIONS.counts, countId, { ...c, state: "SUBMITTED" as const, review, history: [...c.history, { at: tx.now, actorId: this.k.actorId, action: "SUBMITTED" }] });
    });
  }

  /**
   * Manager approval: variances become COUNT_ADJUSTMENT movements (deltas
   * applied to the current balance — history is never overwritten). Lines
   * that moved during the count need an explicit reason.
   */
  async approveCount(countId: string, decisions: Record<string, { reason?: string; skip?: boolean }> = {}, opts: CommandOptions = {}): Promise<InventoryCount> {
    this.k.authorize("stock:count_approve");
    requireKey(opts, "approveCount");
    return this.k.command("inventory.approveCount", opts.idempotencyKey, { countId, decisions }, async (tx) => {
      const c = await tx.require<InventoryCount>(COLLECTIONS.counts, countId, "count");
      this.k.authorizeSite(c.siteId);
      if (c.state !== "SUBMITTED" || !c.review) throw new ProductError("COUNT_STATE_INVALID", { details: { state: c.state } });
      const review = c.review.map((r) => ({ ...r }));
      for (const r of review) {
        const key = `${r.variantId}|${r.lotId ?? ""}`;
        const d = decisions[key] ?? decisions[r.variantId];
        if (d?.skip) continue;
        const variance = parseQty(r.variance);
        if (variance === 0n) continue;
        if (r.movedDuringCount && !d?.reason) throw new ProductError("COUNT_STATE_INVALID", { message: `variant ${r.variantId} moved during the count: a reason is required`, details: { key } });
        if (d?.reason) r.reason = d.reason;
        await this.ledger.move(tx, {
          siteId: c.siteId,
          locationId: c.locationId,
          variantId: r.variantId,
          lotId: r.lotId,
          delta: variance,
          reason: "COUNT_ADJUSTMENT",
          originRef: { type: "InventoryCount", id: c.id },
          correlationId: c.id,
          note: d?.reason ?? "inventory count",
          allowNegative: this.k.policies.allowNegativeStockAdjustments,
        });
      }
      const saved = tx.update(COLLECTIONS.counts, countId, { ...c, review, state: "APPROVED" as const, approvedBy: this.k.actorId, history: [...c.history, { at: tx.now, actorId: this.k.actorId, action: "APPROVED" }] });
      this.k.emit(tx, { type: "InventoryCountApproved", aggregateType: "InventoryCount", aggregateId: c.id, aggregateVersion: tx.versionOf(COLLECTIONS.counts, c.id), siteId: c.siteId, locationId: c.locationId, payload: { variances: review.filter((r) => r.variance !== "0").length } });
      this.k.audit(tx, { action: "count.approve", target: { type: "InventoryCount", id: c.id }, after: { lines: review.length } });
      return saved;
    });
  }

  /** Blind counts hide expected quantities from counters. */
  async getCount(countId: string): Promise<InventoryCount | null> {
    this.k.authorize("stock:count");
    const c = await this.k.store.get<InventoryCount>(COLLECTIONS.counts, countId);
    if (c && c.blind && !this.k.can("stock:count_approve")) {
      return { ...c, snapshot: c.snapshot.map((s) => ({ ...s, expected: "hidden" })), ...(c.review ? { review: c.review.map((r) => ({ ...r, expected: "hidden", variance: "hidden" })) } : {}) };
    }
    return c;
  }

  // ------------------------------------------------------------------ ledger queries & reconciliation

  async listMovements(q: { variantId?: string; siteId?: string; limit?: number; cursor?: string | null } = {}): Promise<Page<StockMovement>> {
    this.k.authorize("stock:read", q.siteId ? { siteId: q.siteId } : {});
    const filters = [
      ...(q.variantId ? [{ field: "variantId", op: "==" as const, value: q.variantId }] : []),
      ...(q.siteId ? [{ field: "siteId", op: "==" as const, value: q.siteId }] : []),
    ];
    // movement ids are time-ordered → $id desc = most recent first
    return this.k.store.list<StockMovement>(COLLECTIONS.movements, { filters, orderBy: { field: "$id", direction: "desc" }, limit: q.limit ?? 50, cursor: q.cursor ?? null });
  }

  async listBalances(q: { siteId: string; variantId?: string; locationId?: string }): Promise<InventoryBalance[]> {
    this.k.authorize("stock:read", { siteId: q.siteId });
    const filters = [{ field: "siteId", op: "==" as const, value: q.siteId }, ...(q.variantId ? [{ field: "variantId", op: "==" as const, value: q.variantId }] : []), ...(q.locationId ? [{ field: "locationId", op: "==" as const, value: q.locationId }] : [])];
    return this.k.store.all<InventoryBalance>(COLLECTIONS.balances, filters, 50000);
  }

  async listLots(variantId: string): Promise<Lot[]> {
    this.k.authorize("stock:read");
    return this.k.store.all<Lot>(COLLECTIONS.lots, [{ field: "variantId", op: "==", value: variantId }], 5000);
  }

  async setLotQuality(lotId: string, quality: Lot["quality"], reason: string, opts: CommandOptions = {}): Promise<Lot> {
    this.k.authorize("stock:adjust");
    return this.k.command("inventory.setLotQuality", opts.idempotencyKey, { lotId, quality, reason }, async (tx) => {
      const lot = await tx.require<Lot>(COLLECTIONS.lots, lotId, "lot");
      this.k.audit(tx, { action: "lot.quality", target: { type: "Lot", id: lotId }, before: { quality: lot.quality }, after: { quality }, reason });
      return tx.update(COLLECTIONS.lots, lotId, { ...lot, quality });
    });
  }

  /**
   * Recomputes balances from the immutable ledger and reports differences.
   * With `repair`, balances are aligned on the ledger (the ledger is the truth),
   * audited, never the other way round.
   */
  async reconcile(q: { siteId: string; repair?: boolean; reason?: string }): Promise<{ checked: number; discrepancies: Array<{ balanceId: string; variantId: string; locationId: string; lotId: string | null; balanceOnHand: string; ledgerOnHand: string }> }> {
    this.k.authorize("stock:reconcile", { siteId: q.siteId });
    const movements = await this.k.store.all<StockMovement>(COLLECTIONS.movements, [{ field: "siteId", op: "==", value: q.siteId }], 200000);
    const sums = new Map<string, { sum: bigint; variantId: string; locationId: string; lotId: string | null }>();
    for (const m of movements) {
      const id = balanceIdOf(m.siteId, m.locationId, m.variantId, m.lotId);
      const cur = sums.get(id) ?? { sum: 0n, variantId: m.variantId, locationId: m.locationId, lotId: m.lotId };
      cur.sum += parseQty(m.delta);
      sums.set(id, cur);
    }
    const balances = await this.k.store.all<InventoryBalance>(COLLECTIONS.balances, [{ field: "siteId", op: "==", value: q.siteId }], 200000);
    const discrepancies: Array<{ balanceId: string; variantId: string; locationId: string; lotId: string | null; balanceOnHand: string; ledgerOnHand: string }> = [];
    const seen = new Set<string>();
    for (const b of balances) {
      seen.add(b.id);
      const s = sums.get(b.id)?.sum ?? 0n;
      if (s !== parseQty(b.onHand)) discrepancies.push({ balanceId: b.id, variantId: b.variantId, locationId: b.locationId, lotId: b.lotId, balanceOnHand: b.onHand, ledgerOnHand: formatQty(s) });
    }
    for (const [id, s] of sums) if (!seen.has(id) && s.sum !== 0n) discrepancies.push({ balanceId: id, variantId: s.variantId, locationId: s.locationId, lotId: s.lotId, balanceOnHand: "missing", ledgerOnHand: formatQty(s.sum) });
    if (q.repair && discrepancies.length) {
      if (!q.reason) throw new ProductError("INVALID_ARGUMENT", { message: "repair requires a reason" });
      this.k.authorize("stock:count_approve");
      for (const d of discrepancies.filter((x) => x.balanceOnHand !== "missing")) {
        await this.k.store.transact(async (tx) => {
          const b = await tx.require<InventoryBalance>(COLLECTIONS.balances, d.balanceId);
          tx.update(COLLECTIONS.balances, b.id, { ...b, onHand: d.ledgerOnHand });
          this.k.audit(tx, { action: "balance.repair", target: { type: "InventoryBalance", id: b.id }, before: { onHand: b.onHand }, after: { onHand: d.ledgerOnHand }, reason: q.reason! });
        });
      }
    }
    return { checked: balances.length, discrepancies };
  }
}

function formatCost(v: bigint, scale: number): string {
  const neg = v < 0n;
  const s = (neg ? -v : v).toString().padStart(scale + 1, "0");
  return `${neg ? "-" : ""}${s.slice(0, -scale)}.${s.slice(-scale)}`;
}

/** Unit cost of one bundle = sum of component costs / bundles consumed. */
function bundleUnitCost(parts: Array<{ qty: bigint; cost: UnitCostSnapshot }>, bundles: bigint, currency: string, scale: number): UnitCostSnapshot {
  if (!parts.length || parts.some((p) => p.cost.amount === null)) return { amount: null, currency, method: "HISTORICAL", quality: "MISSING" };
  let total = 0n;
  for (const p of parts) total += (parseScaled(p.cost.amount!, scale) * p.qty) / QTY_ONE;
  const per = bundles === 0n ? 0n : (total * QTY_ONE) / bundles;
  return { amount: formatCost(per, scale), currency, method: "HISTORICAL", quality: parts.every((p) => p.cost.quality === "KNOWN") ? "KNOWN" : "ESTIMATED" };
}
