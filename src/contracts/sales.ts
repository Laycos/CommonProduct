import { z } from "zod";
import { ChannelSchema, IdSchema, PositiveQtySchema, RefSchema, type Persisted, type Ref } from "./common.js";
import type { UnitCostSnapshot } from "./inventory.js";

export const SALE_STATES = ["DRAFT", "RESERVED", "COMMITTED", "CANCELLED", "PARTIAL_RETURN", "RETURNED"] as const;
export type SaleState = (typeof SALE_STATES)[number];

export const SaleLineInputSchema = z.object({
  /** Must match a quote line (prices come from the server-side quote, never from the client). */
  quoteLineId: z.string().max(64),
  /** Workshop: link to an existing consumption line — no new stock exit. */
  consumptionRef: z.object({ consumptionId: IdSchema, lineId: z.string().max(64) }).optional(),
  /** Pre-reserved stock for this line (reservation allocation line). */
  reservationLineId: z.string().max(64).optional(),
  lotId: IdSchema.optional(),
  serials: z.array(z.string().min(1).max(64)).max(500).optional(),
});

export const SaleCommitSchema = z.object({
  /** Commit a sale prepared with `sales.prepare` (stock already reserved). */
  saleId: IdSchema.optional(),
  quoteId: IdSchema,
  /** Quote version the customer agreed to; divergence → QUOTE_DIVERGED. */
  quoteVersion: z.number().int().positive(),
  siteId: IdSchema,
  locationId: IdSchema.optional(),
  channel: ChannelSchema,
  lines: z.array(SaleLineInputSchema).min(1).max(100),
  reservationId: IdSchema.optional(),
  /** Business order of the app (repair order, POS ticket…) — opaque reference. */
  orderRef: RefSchema.optional(),
  /** Optional link to the app's payment/invoice records (never a payment status). */
  externalRefs: z.array(RefSchema).max(10).default([]),
  /** For a counter sale paid before commit: commit failures create a reconciliation case. */
  paymentAlreadyCaptured: z.boolean().default(false),
});
export type SaleCommitInput = z.input<typeof SaleCommitSchema>;

export interface ProductSaleLine {
  lineId: string;
  variantId: string;
  productId: string;
  sku: string;
  name: string;
  productType: string;
  quantity: string;
  baseQuantity: string;
  unit: string;
  unitPrice: string;
  taxMode: "INCLUSIVE" | "EXCLUSIVE";
  discount: { kind: string; value: string; amount: string; reason?: string } | null;
  taxRate: string;
  fiscalCategory: string;
  net: string;
  tax: string;
  gross: string;
  ruleId: string;
  /** Known unit cost at the time of sale (null + quality MISSING when unknown). */
  unitCost: UnitCostSnapshot;
  /** Movement(s) that caused the stock exit (or the consumption they came from). */
  stockCause: { kind: "SALE_MOVEMENT"; movementIds: string[] } | { kind: "CONSUMPTION"; consumptionId: string; consumptionLineId: string } | { kind: "NONE" };
  returnedQuantity: string;
  consumptionRef?: { consumptionId: string; lineId: string };
  lotId?: string | null;
  serials?: string[];
}

export interface ProductSale extends Persisted {
  state: SaleState;
  channel: string;
  siteId: string;
  currency: string;
  quoteId: string;
  quoteVersion: number;
  lines: ProductSaleLine[];
  totals: { net: string; tax: string; gross: string; discount: string };
  orderRef?: Ref;
  externalRefs: Ref[];
  reservationId?: string;
  committedAt?: string;
  actorId: string;
  isDemo: boolean;
  history: Array<{ at: string; actorId: string; action: string; detail?: string }>;
}

export const ReturnSchema = z.object({
  saleId: IdSchema,
  lines: z
    .array(
      z.object({
        saleLineId: z.string().max(64),
        quantity: PositiveQtySchema,
        disposition: z.enum(["RESTOCK", "QUARANTINE", "SCRAP"]),
        condition: z.enum(["UNUSED", "OPENED", "USED", "MOUNTED", "DEFECTIVE"]).default("UNUSED"),
        reason: z.string().trim().min(2).max(300),
        locationId: IdSchema.optional(),
        lotId: IdSchema.optional(),
        serials: z.array(z.string()).optional(),
      }),
    )
    .min(1)
    .max(100),
  /** Manager approval: required for restocking used/mounted/workshop-consumed goods. */
  approvedBy: z.string().max(128).optional(),
  externalRefs: z.array(RefSchema).max(10).default([]),
});
export type ReturnInput = z.input<typeof ReturnSchema>;

export interface ProductReturn extends Persisted {
  saleId: string;
  siteId: string;
  currency: string;
  lines: Array<{
    lineId: string;
    saleLineId: string;
    variantId: string;
    quantity: string;
    disposition: "RESTOCK" | "QUARANTINE" | "SCRAP";
    condition: string;
    reason: string;
    /** Historical values from the sale snapshot. */
    unitPrice: string;
    net: string;
    tax: string;
    gross: string;
    unitCost: UnitCostSnapshot;
    movementId: string | null;
    locationId: string | null;
  }>;
  totals: { net: string; tax: string; gross: string };
  approvedBy?: string;
  actorId: string;
  externalRefs: Ref[];
  isDemo: boolean;
}

export interface ReconciliationCase extends Persisted {
  state: "OPEN" | "RESOLVED";
  kind: "PAYMENT_WITHOUT_COMMIT" | "RESERVATION_EXPIRED_AFTER_PAYMENT" | "STOCK_MISMATCH" | "OTHER";
  refs: Ref[];
  detail: string;
  openedBy: string;
  resolution?: { at: string; actorId: string; note: string };
}

export const SaleIntentSchema = z.object({
  quoteId: IdSchema,
  quoteVersion: z.number().int().positive(),
  siteId: IdSchema,
  channel: ChannelSchema,
  ttlSeconds: z.number().int().min(60).max(24 * 3600).default(900),
  orderRef: RefSchema.optional(),
});
export type SaleIntentInput = z.input<typeof SaleIntentSchema>;
export { PositiveQtySchema };
