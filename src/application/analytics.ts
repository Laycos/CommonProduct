/**
 * Product reporting. Rules: never mix currencies, never treat a missing cost
 * as zero (coverage is reported), margins are estimates.
 */
import type { CostRecord, InventoryBalance, InventoryCount, Reservation, StockMovement } from "../contracts/inventory.js";
import type { Variant } from "../contracts/product.js";
import type { ProductReturn, ProductSale } from "../contracts/sales.js";
import { formatQty, formatScaled, parseQty, parseScaled, QTY_ONE } from "../domain/decimal.js";
import { toCsv } from "../domain/csv.js";
import type { Kernel } from "../infrastructure/kernel.js";
import { COLLECTIONS } from "../infrastructure/store.js";
import { COST_EXTRA_SCALE } from "./ledger.js";

export interface Period {
  from: string;
  to: string;
}

const inPeriod = (iso: string | undefined, p: Period) => !!iso && iso >= p.from && iso < p.to;

export class AnalyticsService {
  constructor(private readonly k: Kernel) {}

  /** On-hand / reserved / available per variant for a site, with low-stock flags. */
  async stockSummary(siteId: string): Promise<Array<{ variantId: string; sku: string; onHand: string; reserved: string; available: string; nonSellable: string; lowStock: boolean }>> {
    this.k.authorize("analytics:read", { siteId });
    const balances = await this.k.store.all<InventoryBalance>(COLLECTIONS.balances, [{ field: "siteId", op: "==", value: siteId }], 200000);
    const variants = await this.k.store.getMany<Variant>(COLLECTIONS.variants, [...new Set(balances.map((b) => b.variantId))]);
    const agg = new Map<string, { onHand: bigint; reserved: bigint; available: bigint; nonSellable: bigint }>();
    for (const b of balances) {
      const a = agg.get(b.variantId) ?? { onHand: 0n, reserved: 0n, available: 0n, nonSellable: 0n };
      const oh = parseQty(b.onHand);
      const rs = parseQty(b.reserved);
      a.onHand += oh;
      a.reserved += rs;
      if (b.sellable) a.available += oh - rs;
      else a.nonSellable += oh;
      agg.set(b.variantId, a);
    }
    return [...agg].map(([variantId, a]) => {
      const v = variants.get(variantId);
      return {
        variantId,
        sku: v?.sku ?? "?",
        onHand: formatQty(a.onHand),
        reserved: formatQty(a.reserved),
        available: formatQty(a.available),
        nonSellable: formatQty(a.nonSellable),
        lowStock: v?.reorderPoint !== undefined && a.available <= parseQty(v.reorderPoint),
      };
    });
  }

  /** Inventory value at weighted-average cost; quantities without known cost are reported, not valued at zero. */
  async valuation(siteId: string): Promise<{ currency: string; value: string; valuedQuantity: string; unvaluedQuantity: string; coverage: string; estimated: boolean }> {
    this.k.authorize("analytics:read", { siteId });
    const site = await this.k.store.get<{ currency: string }>(COLLECTIONS.sites, siteId);
    const currency = site?.currency ?? "EUR";
    const scale = this.k.currencies.scale(currency) + COST_EXTRA_SCALE;
    const balances = await this.k.store.all<InventoryBalance>(COLLECTIONS.balances, [{ field: "siteId", op: "==", value: siteId }], 200000);
    const costs = await this.k.store.all<CostRecord>(COLLECTIONS.costs, [{ field: "siteId", op: "==", value: siteId }], 200000);
    const byVariant = new Map(costs.map((c) => [c.variantId, c]));
    let value = 0n;
    let valued = 0n;
    let unvalued = 0n;
    let estimated = false;
    for (const b of balances) {
      const q = parseQty(b.onHand);
      if (q <= 0n) continue;
      const c = byVariant.get(b.variantId);
      if (!c || c.averageCost === null || c.currency !== currency) {
        unvalued += q;
        continue;
      }
      if (c.quality !== "KNOWN") estimated = true;
      value += (parseScaled(c.averageCost, scale) * q) / QTY_ONE;
      valued += q;
    }
    const total = valued + unvalued;
    return {
      currency,
      value: formatScaled(value / 10n ** BigInt(COST_EXTRA_SCALE), scale - COST_EXTRA_SCALE),
      valuedQuantity: formatQty(valued),
      unvaluedQuantity: formatQty(unvalued),
      coverage: total === 0n ? "1" : formatScaled((valued * 10000n) / total, 4),
      estimated,
    };
  }

  async movementsByCause(siteId: string, period: Period): Promise<Record<string, { count: number; quantityIn: string; quantityOut: string }>> {
    this.k.authorize("analytics:read", { siteId });
    const mvs = (await this.k.store.all<StockMovement>(COLLECTIONS.movements, [{ field: "siteId", op: "==", value: siteId }], 500000)).filter((m) => inPeriod(m.occurredAt, period));
    const out: Record<string, { count: number; inQ: bigint; outQ: bigint }> = {};
    for (const m of mvs) {
      const o = (out[m.reason] ??= { count: 0, inQ: 0n, outQ: 0n });
      o.count++;
      const d = parseQty(m.delta);
      if (d > 0n) o.inQ += d;
      else o.outQ -= d;
    }
    return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, { count: v.count, quantityIn: formatQty(v.inQ), quantityOut: formatQty(v.outQ) }]));
  }

  /** Net product sales per currency (sales − returns), top SKUs and estimated margin with cost coverage. */
  async salesSummary(period: Period, siteId?: string): Promise<{
    byCurrency: Record<string, { grossSales: string; grossReturns: string; netRevenue: string; netExTax: string; estimatedCost: string; estimatedMargin: string | null; costCoverage: string; salesCount: number; returnsCount: number }>;
    topSkus: Array<{ sku: string; quantity: string }>;
    excludedDemo: number;
  }> {
    this.k.authorize("analytics:read", siteId ? { siteId } : {});
    const sales = (await this.k.store.all<ProductSale>(COLLECTIONS.sales, siteId ? [{ field: "siteId", op: "==", value: siteId }] : [], 500000)).filter(
      (s) => (s.state === "COMMITTED" || s.state === "PARTIAL_RETURN" || s.state === "RETURNED") && inPeriod(s.committedAt, period),
    );
    const returns = (await this.k.store.all<ProductReturn>(COLLECTIONS.returns, siteId ? [{ field: "siteId", op: "==", value: siteId }] : [], 500000)).filter((r) => inPeriod(r.createdAt, period));
    const excludedDemo = this.k.demo ? 0 : sales.filter((s) => s.isDemo).length;
    const real = this.k.demo ? sales : sales.filter((s) => !s.isDemo);
    const acc = new Map<string, { gs: bigint; gr: bigint; net: bigint; cost: bigint; costedNet: bigint; totalNet: bigint; sc: number; rc: number }>();
    const qty = new Map<string, bigint>();
    for (const s of real) {
      const sc = this.k.currencies.scale(s.currency);
      const a = acc.get(s.currency) ?? { gs: 0n, gr: 0n, net: 0n, cost: 0n, costedNet: 0n, totalNet: 0n, sc: 0, rc: 0 };
      a.gs += parseScaled(s.totals.gross, sc);
      a.net += parseScaled(s.totals.net, sc);
      a.sc++;
      for (const l of s.lines) {
        const lineNet = parseScaled(l.net, sc);
        a.totalNet += lineNet;
        if (l.unitCost.amount !== null && l.unitCost.currency === s.currency) {
          a.cost += (parseScaled(l.unitCost.amount, sc + COST_EXTRA_SCALE) * parseQty(l.baseQuantity)) / QTY_ONE / 10n ** BigInt(COST_EXTRA_SCALE);
          a.costedNet += lineNet;
        }
        qty.set(l.sku, (qty.get(l.sku) ?? 0n) + parseQty(l.baseQuantity));
      }
      acc.set(s.currency, a);
    }
    for (const r of returns.filter((x) => this.k.demo || !x.isDemo)) {
      const sc = this.k.currencies.scale(r.currency);
      const a = acc.get(r.currency) ?? { gs: 0n, gr: 0n, net: 0n, cost: 0n, costedNet: 0n, totalNet: 0n, sc: 0, rc: 0 };
      a.gr += parseScaled(r.totals.gross, sc);
      a.net -= parseScaled(r.totals.net, sc);
      a.rc++;
      acc.set(r.currency, a);
    }
    const byCurrency: Record<string, { grossSales: string; grossReturns: string; netRevenue: string; netExTax: string; estimatedCost: string; estimatedMargin: string | null; costCoverage: string; salesCount: number; returnsCount: number }> = {};
    for (const [cur, a] of acc) {
      const sc = this.k.currencies.scale(cur);
      const coverage = a.totalNet === 0n ? 0n : (a.costedNet * 10000n) / a.totalNet;
      byCurrency[cur] = {
        grossSales: formatScaled(a.gs, sc),
        grossReturns: formatScaled(a.gr, sc),
        netRevenue: formatScaled(a.gs - a.gr, sc),
        netExTax: formatScaled(a.net, sc),
        estimatedCost: formatScaled(a.cost, sc),
        // margin only over lines whose cost is known
        estimatedMargin: a.costedNet === 0n ? null : formatScaled(a.costedNet - a.cost, sc),
        costCoverage: formatScaled(coverage, 4),
        salesCount: a.sc,
        returnsCount: a.rc,
      };
    }
    const topSkus = [...qty].sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0)).slice(0, 20).map(([sku, q]) => ({ sku, quantity: formatQty(q) }));
    return { byCurrency, topSkus, excludedDemo };
  }

  /** Variants with stock but no outgoing movement during the period. */
  async dormantStock(siteId: string, period: Period): Promise<Array<{ variantId: string; onHand: string }>> {
    this.k.authorize("analytics:read", { siteId });
    const balances = await this.k.store.all<InventoryBalance>(COLLECTIONS.balances, [{ field: "siteId", op: "==", value: siteId }], 200000);
    const mvs = (await this.k.store.all<StockMovement>(COLLECTIONS.movements, [{ field: "siteId", op: "==", value: siteId }], 500000)).filter((m) => inPeriod(m.occurredAt, period) && parseQty(m.delta) < 0n);
    const moving = new Set(mvs.map((m) => m.variantId));
    const agg = new Map<string, bigint>();
    for (const b of balances) agg.set(b.variantId, (agg.get(b.variantId) ?? 0n) + parseQty(b.onHand));
    return [...agg].filter(([id, q]) => q > 0n && !moving.has(id)).map(([variantId, q]) => ({ variantId, onHand: formatQty(q) }));
  }

  async operationalAlerts(siteId: string): Promise<{ expiredActiveReservations: number; countVariances: number; openReconciliations: number }> {
    this.k.authorize("analytics:read", { siteId });
    const now = this.k.nowIso();
    const rsv = (await this.k.store.all<Reservation>(COLLECTIONS.reservations, [{ field: "siteId", op: "==", value: siteId }], 200000)).filter((r) => (r.state === "ACTIVE" || r.state === "PARTIALLY_CONSUMED") && r.expiresAt && r.expiresAt < now);
    const counts = (await this.k.store.all<InventoryCount>(COLLECTIONS.counts, [{ field: "siteId", op: "==", value: siteId }], 20000)).filter((c) => c.state === "APPROVED");
    const variances = counts.reduce((n, c) => n + (c.review ?? []).filter((r) => r.variance !== "0").length, 0);
    const rc = await this.k.store.count(COLLECTIONS.reconciliations, [{ field: "state", op: "==", value: "OPEN" }]);
    return { expiredActiveReservations: rsv.length, countVariances: variances, openReconciliations: rc };
  }

  /** CSV export with formula-injection protection. */
  async exportStockCsv(siteId: string): Promise<string> {
    const rows = await this.stockSummary(siteId);
    return toCsv([["sku", "variant_id", "on_hand", "reserved", "available", "non_sellable", "low_stock"], ...rows.map((r) => [r.sku, r.variantId, r.onHand, r.reserved, r.available, r.nonSellable, r.lowStock])]);
  }
}
