/**
 * The stock ledger: the ONLY code path that changes balances. Every physical
 * change writes an immutable movement and the balance in the same atomic
 * batch; reservations change `reserved` only.
 */
import type { Ref } from "../contracts/common.js";
import { ProductError } from "../contracts/errors.js";
import type { CostRecord, InventoryBalance, Location, Lot, MovementReason, SerialRecord, Site, StockMovement, UnitCostSnapshot } from "../contracts/inventory.js";
import type { Product, Variant } from "../contracts/product.js";
import { divRound, formatQty, formatScaled, parseQty, parseScaled, QTY_ONE } from "../domain/decimal.js";
import { keyId } from "../domain/hash.js";
import { explode } from "../domain/bundle.js";
import type { Kernel } from "../infrastructure/kernel.js";
import { COLLECTIONS, type Doc, type UnitOfWork } from "../infrastructure/store.js";

export const balanceIdOf = (siteId: string, locationId: string, variantId: string, lotId: string | null) => keyId("bal", siteId, locationId, variantId, lotId ?? "-");
export const costIdOf = (siteId: string, variantId: string) => keyId("cost", siteId, variantId);
export const lotIdOf = (variantId: string, lotCode: string) => keyId("lot", variantId, lotCode.trim().toUpperCase());
export const serialIdOf = (variantId: string, serial: string) => keyId("ser", variantId, serial.trim().toUpperCase());

/** Average costs are kept with 4 extra decimals beyond the currency precision. */
export const COST_EXTRA_SCALE = 4;

export type VariantReader = (ids: string[]) => Promise<Map<string, Variant>>;

/**
 * Physical stock needs of `qty` units of a variant: bundles are expanded
 * recursively (each component counted once per bundle unit) and non-stock
 * components (services, untracked consumables) are dropped — they never move
 * stock.
 */
export async function stockNeeds(read: VariantReader, v: Variant, qty: bigint): Promise<Map<string, bigint>> {
  if (!v.composition) return v.stockTracked ? new Map([[v.id, qty]]) : new Map();
  const map = new Map<string, Array<{ variantId: string; quantity: string }>>([[v.id, v.composition.components]]);
  const all = new Map<string, Variant>([[v.id, v]]);
  let frontier = v.composition.components.map((c) => c.variantId);
  for (let d = 0; d < 8 && frontier.length; d++) {
    const docs = await read(frontier.filter((id) => !all.has(id)));
    frontier = [];
    for (const c of docs.values()) {
      all.set(c.id, c);
      if (c.composition && !map.has(c.id)) {
        map.set(c.id, c.composition.components);
        frontier.push(...c.composition.components.map((x) => x.variantId));
      }
    }
  }
  const per = explode(v.id, qty, map);
  const out = new Map<string, bigint>();
  for (const [id, need] of per) {
    const c = all.get(id);
    if (!c) throw new ProductError("NOT_FOUND", { message: `bundle component ${id} not found` });
    if (c.stockTracked && !c.composition) out.set(id, need);
  }
  return out;
}

export interface MoveSpec {
  siteId: string;
  locationId: string;
  variantId: string;
  lotId: string | null;
  delta: bigint;
  /** Change of the reserved quantity on the same balance (consumption of a reservation: -q). */
  reserveDelta?: bigint;
  reason: MovementReason;
  originRef: Ref & { lineId?: string };
  correlationId: string;
  /** Incoming cost (RECEIPT/TRANSFER_IN/RETURN): updates the weighted average. */
  unitCost?: UnitCostSnapshot;
  serials?: string[];
  note?: string;
  allowNegative?: boolean;
}

export class Ledger {
  constructor(private readonly k: Kernel) {}

  async site(tx: UnitOfWork, siteId: string): Promise<Doc<Site>> {
    this.k.authorizeSite(siteId);
    return tx.require<Site>(COLLECTIONS.sites, siteId, "site");
  }

  async location(tx: UnitOfWork, siteId: string, locationId: string): Promise<Doc<Location>> {
    const loc = await tx.require<Location>(COLLECTIONS.locations, locationId, "location");
    if (loc.siteId !== siteId) throw new ProductError("INVALID_ARGUMENT", { message: `location ${locationId} does not belong to site ${siteId}` });
    if (!loc.active) throw new ProductError("INVALID_ARGUMENT", { message: `location ${locationId} is inactive` });
    return loc;
  }

  costScale(currency: string): number {
    return this.k.currencies.scale(currency) + COST_EXTRA_SCALE;
  }

  /** Current weighted-average cost snapshot (MISSING when unknown — never zero). */
  async costSnapshot(tx: UnitOfWork, siteId: string, variantId: string): Promise<UnitCostSnapshot> {
    const site = await tx.require<Site>(COLLECTIONS.sites, siteId, "site");
    const c = await tx.get<CostRecord>(COLLECTIONS.costs, costIdOf(siteId, variantId));
    if (!c || c.averageCost === null) return { amount: null, currency: site.currency, method: "WEIGHTED_AVERAGE", quality: "MISSING" };
    return { amount: c.averageCost, currency: c.currency, method: "WEIGHTED_AVERAGE", quality: c.quality };
  }

  private async updateCost(tx: UnitOfWork, siteId: string, variantId: string, delta: bigint, incoming?: UnitCostSnapshot): Promise<void> {
    const site = await tx.require<Site>(COLLECTIONS.sites, siteId, "site");
    const id = costIdOf(siteId, variantId);
    const cur = await tx.get<CostRecord>(COLLECTIONS.costs, id);
    const scale = this.costScale(site.currency);
    const basis = cur ? parseQty(cur.quantityBasis) : 0n;
    let avg = cur?.averageCost != null ? parseScaled(cur.averageCost, scale) : null;
    let quality: CostRecord["quality"] = cur?.quality ?? "MISSING";
    if (delta > 0n) {
      const inCost = incoming?.amount != null && incoming.currency === site.currency ? parseScaled(incoming.amount, scale) : null;
      if (incoming?.amount != null && incoming.currency !== site.currency) {
        throw new ProductError("CURRENCY_MISMATCH", { message: `cost in ${incoming.currency} at a ${site.currency} site (no implicit FX)` });
      }
      if (inCost === null) {
        quality = avg === null ? "MISSING" : basis > 0n ? "ESTIMATED" : quality;
      } else if (avg === null || basis <= 0n) {
        quality = avg === null && basis > 0n ? "ESTIMATED" : incoming!.quality === "KNOWN" ? "KNOWN" : "ESTIMATED";
        avg = inCost;
      } else {
        avg = divRound(avg * basis + inCost * delta, basis + delta, "HALF_EVEN");
        if (incoming!.quality !== "KNOWN") quality = "ESTIMATED";
      }
    }
    let nextBasis = basis + delta;
    if (nextBasis < 0n) nextBasis = 0n;
    const rec = {
      id,
      dataSpaceId: this.k.ctx.dataSpaceId,
      siteId,
      variantId,
      currency: site.currency,
      averageCost: avg === null ? null : formatScaled(avg, scale),
      quantityBasis: formatQty(nextBasis),
      quality,
      method: "WEIGHTED_AVERAGE" as const,
    };
    if (cur) tx.update(COLLECTIONS.costs, id, rec);
    else tx.create(COLLECTIONS.costs, id, rec);
  }

  /** Applies one physical movement: immutable ledger entry + balance + cost, atomically with the caller's batch. */
  async move(tx: UnitOfWork, m: MoveSpec): Promise<Doc<StockMovement>> {
    if (m.delta === 0n && !m.reserveDelta) throw new ProductError("INVALID_ARGUMENT", { message: "zero movement" });
    const loc = await this.location(tx, m.siteId, m.locationId);
    const variant = await tx.require<Variant>(COLLECTIONS.variants, m.variantId, "variant");
    if (!variant.stockTracked) throw new ProductError("INVALID_ARGUMENT", { message: `variant ${variant.sku} is not stock-tracked (service/untracked)` });
    const id = balanceIdOf(m.siteId, m.locationId, m.variantId, m.lotId);
    const cur = await tx.get<InventoryBalance>(COLLECTIONS.balances, id);
    const onHand = (cur ? parseQty(cur.onHand) : 0n) + m.delta;
    const reserved = (cur ? parseQty(cur.reserved) : 0n) + (m.reserveDelta ?? 0n);
    if (reserved < 0n) throw new ProductError("INVALID_ARGUMENT", { message: "reserved quantity would become negative", details: { balanceId: id } });
    if (!m.allowNegative && onHand < 0n) {
      throw new ProductError(m.reason === "SALE" || m.reason === "CONSUMPTION" ? "INSUFFICIENT_STOCK" : "NEGATIVE_STOCK_FORBIDDEN", {
        details: { variantId: m.variantId, locationId: m.locationId, lotId: m.lotId, onHand: cur?.onHand ?? "0", delta: formatQty(m.delta) },
      });
    }
    if (!m.allowNegative && onHand < reserved) {
      throw new ProductError("INSUFFICIENT_STOCK", { message: "movement would consume stock reserved by others", details: { variantId: m.variantId, locationId: m.locationId, reserved: formatQty(reserved) } });
    }
    let unitCost: UnitCostSnapshot;
    if (m.delta > 0n && m.unitCost) unitCost = m.unitCost;
    else unitCost = await this.costSnapshot(tx, m.siteId, m.variantId);
    if (m.delta !== 0n) await this.updateCost(tx, m.siteId, m.variantId, m.delta, m.delta > 0n ? m.unitCost ?? unitCost : undefined);

    // serial numbers
    if (variant.tracking === "SERIAL" && m.delta !== 0n) {
      const serials = m.serials ?? [];
      const abs = m.delta < 0n ? -m.delta : m.delta;
      if (abs % QTY_ONE !== 0n || BigInt(serials.length) * QTY_ONE !== abs) throw new ProductError("INVALID_ARGUMENT", { message: `serial-tracked ${variant.sku}: one serial per unit required` });
      for (const s of serials) {
        const sid = serialIdOf(variant.id, s);
        const sr = await tx.get<SerialRecord>(COLLECTIONS.serials, sid);
        if (m.delta > 0n) {
          if (sr && sr.status !== "OUT") throw new ProductError("SERIAL_CONFLICT", { details: { serial: s, status: sr.status } });
          const rec = { id: sid, dataSpaceId: this.k.ctx.dataSpaceId, variantId: variant.id, serial: s, status: loc.sellable ? ("IN_STOCK" as const) : ("QUARANTINE" as const), locationId: loc.id, lotId: m.lotId ?? undefined };
          if (sr) tx.update(COLLECTIONS.serials, sid, rec);
          else tx.create(COLLECTIONS.serials, sid, rec);
        } else {
          if (!sr || sr.status === "OUT" || sr.locationId !== loc.id) throw new ProductError("SERIAL_CONFLICT", { message: `serial ${s} is not in stock at ${loc.code}`, details: { serial: s } });
          tx.update(COLLECTIONS.serials, sid, { ...sr, status: "OUT" as const, locationId: loc.id });
        }
      }
    }

    const balance = {
      id,
      dataSpaceId: this.k.ctx.dataSpaceId,
      siteId: m.siteId,
      locationId: m.locationId,
      variantId: m.variantId,
      lotId: m.lotId,
      onHand: formatQty(onHand),
      reserved: formatQty(reserved),
      sellable: loc.sellable,
      lastMovementId: cur?.lastMovementId ?? null,
      movementCount: cur?.movementCount ?? 0,
    };
    const movementId = this.k.newId("mv");
    if (m.delta !== 0n) {
      balance.lastMovementId = movementId;
      balance.movementCount += 1;
    }
    if (cur) tx.update(COLLECTIONS.balances, id, balance);
    else tx.create(COLLECTIONS.balances, id, balance);
    const versionAfter = tx.versionOf(COLLECTIONS.balances, id);

    let movement: Doc<StockMovement> | null = null;
    if (m.delta !== 0n) {
      const rec: Omit<StockMovement, "version" | "createdAt" | "updatedAt"> = {
        id: movementId,
        movementId,
        dataSpaceId: this.k.ctx.dataSpaceId,
        siteId: m.siteId,
        locationId: m.locationId,
        variantId: m.variantId,
        lotId: m.lotId,
        ...(m.serials?.length ? { serials: m.serials } : {}),
        delta: formatQty(m.delta),
        reason: m.reason,
        originRef: m.originRef,
        actorId: this.k.actorId,
        correlationId: m.correlationId,
        occurredAt: tx.now,
        unitCost,
        balanceVersionAfter: versionAfter,
        onHandAfter: formatQty(onHand),
        ...(m.note ? { note: m.note } : {}),
        isDemo: this.k.demo,
      };
      movement = tx.create(COLLECTIONS.movements, movementId, rec);
      // product can no longer be deleted / have its unit changed
      const product = await tx.require<Product>(COLLECTIONS.products, variant.productId, "product");
      if (!product.used) tx.update(COLLECTIONS.products, product.id, { ...product, used: true });
    }
    this.k.emit(tx, {
      type: "StockChanged",
      aggregateType: "InventoryBalance",
      aggregateId: id,
      aggregateVersion: versionAfter,
      siteId: m.siteId,
      locationId: m.locationId,
      correlationId: m.correlationId,
      payload: { variantId: m.variantId, lotId: m.lotId, onHand: balance.onHand, reserved: balance.reserved, delta: formatQty(m.delta), reason: m.reason, ...(movement ? { movementId } : {}) },
    });
    return (movement ?? ({ movementId: "", id: "" } as Doc<StockMovement>));
  }

  /**
   * Picks sellable balances for a quantity (FEFO by lot expiry, then FIFO),
   * reading them inside the unit of work so the commit is revision-checked.
   */
  async allocate(
    tx: UnitOfWork,
    q: { siteId: string; variantId: string; quantity: bigint; locationId?: string | undefined; lotId?: string | undefined; channel?: string | undefined },
  ): Promise<Array<{ balance: Doc<InventoryBalance>; take: bigint }>> {
    const listed = await this.k.store.all<InventoryBalance>(
      COLLECTIONS.balances,
      [
        { field: "variantId", op: "==", value: q.variantId },
        { field: "siteId", op: "==", value: q.siteId },
      ],
      5000,
    );
    const tracked = await tx.getMany<InventoryBalance>(COLLECTIONS.balances, listed.map((b) => b.id));
    const candidates = [...tracked.values()].filter((b) => b.sellable && (!q.locationId || b.locationId === q.locationId) && (!q.lotId || b.lotId === q.lotId));
    const locations = await tx.getMany<Location>(COLLECTIONS.locations, candidates.map((b) => b.locationId));
    const lots = await tx.getMany<Lot>(COLLECTIONS.lots, candidates.map((b) => b.lotId).filter((x): x is string => !!x));
    const today = tx.now.slice(0, 10);
    const usable = candidates.filter((b) => {
      const loc = locations.get(b.locationId);
      if (!loc?.active || !loc.sellable) return false;
      if (q.channel && loc.channels.length && !loc.channels.includes(q.channel)) return false;
      if (b.lotId) {
        const lot = lots.get(b.lotId);
        if (!lot || lot.quality !== "OK") return false;
        if (lot.expiryDate && lot.expiryDate < today) return false;
      }
      return true;
    });
    const fefo = this.k.policies.lotAllocation === "FEFO";
    usable.sort((a, b) => {
      const la = a.lotId ? lots.get(a.lotId) : undefined;
      const lb = b.lotId ? lots.get(b.lotId) : undefined;
      if (fefo) {
        const ea = la?.expiryDate ?? "9999-12-31";
        const eb = lb?.expiryDate ?? "9999-12-31";
        if (ea !== eb) return ea < eb ? -1 : 1;
      }
      const ca = la?.createdAt ?? "";
      const cb = lb?.createdAt ?? "";
      if (ca !== cb) return ca < cb ? -1 : 1;
      return a.id < b.id ? -1 : 1;
    });
    let remaining = q.quantity;
    const out: Array<{ balance: Doc<InventoryBalance>; take: bigint }> = [];
    let total = 0n;
    for (const b of usable) {
      const avail = parseQty(b.onHand) - parseQty(b.reserved);
      if (avail <= 0n) continue;
      total += avail;
      if (remaining <= 0n) continue;
      const take = avail < remaining ? avail : remaining;
      out.push({ balance: b, take });
      remaining -= take;
    }
    if (remaining > 0n) {
      throw new ProductError("INSUFFICIENT_STOCK", { details: { variantId: q.variantId, siteId: q.siteId, requested: formatQty(q.quantity), available: formatQty(total) } });
    }
    return out;
  }

  /** Adds/removes reserved quantity on a balance (no ledger entry: nothing moved physically). */
  async reserveOn(tx: UnitOfWork, balanceId: string, delta: bigint, correlationId: string): Promise<void> {
    const b = await tx.require<InventoryBalance>(COLLECTIONS.balances, balanceId, "balance");
    const reserved = parseQty(b.reserved) + delta;
    if (reserved < 0n) throw new ProductError("INVALID_ARGUMENT", { message: "reserved would become negative" });
    if (delta > 0n && reserved > parseQty(b.onHand)) throw new ProductError("INSUFFICIENT_STOCK", { details: { variantId: b.variantId, locationId: b.locationId } });
    const next = { ...b, reserved: formatQty(reserved) };
    tx.update(COLLECTIONS.balances, balanceId, next);
    this.k.emit(tx, {
      type: "StockChanged",
      aggregateType: "InventoryBalance",
      aggregateId: balanceId,
      aggregateVersion: tx.versionOf(COLLECTIONS.balances, balanceId),
      siteId: b.siteId,
      locationId: b.locationId,
      correlationId,
      payload: { variantId: b.variantId, lotId: b.lotId, onHand: b.onHand, reserved: next.reserved, reservedDelta: formatQty(delta) },
    });
  }

  /** Weighted total cost of a set of movements → unit cost snapshot for a line (MISSING if any part is unknown). */
  static aggregateCost(parts: Array<{ qty: bigint; cost: UnitCostSnapshot }>, currency: string, scale: number): UnitCostSnapshot {
    if (!parts.length) return { amount: null, currency, method: "HISTORICAL", quality: "MISSING" };
    if (parts.some((p) => p.cost.amount === null)) return { amount: null, currency, method: "HISTORICAL", quality: "MISSING" };
    let total = 0n;
    let qty = 0n;
    for (const p of parts) {
      total += parseScaled(p.cost.amount!, scale) * p.qty;
      qty += p.qty;
    }
    const quality = parts.every((p) => p.cost.quality === "KNOWN") ? "KNOWN" : "ESTIMATED";
    return { amount: formatScaled(divRound(total, qty === 0n ? 1n : qty, "HALF_EVEN"), scale), currency, method: "HISTORICAL", quality };
  }
}
