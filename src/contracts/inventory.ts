import { z } from "zod";
import { DecimalSchema, IdSchema, IsoDateSchema, IsoDateTimeSchema, NonNegDecimalSchema, PositiveQtySchema, RefSchema, type Money, type Persisted, type Ref } from "./common.js";

export const LOCATION_TYPES = ["WAREHOUSE", "STORE", "BIN", "QUARANTINE", "DAMAGED", "TRANSIT", "WORKSHOP"] as const;
export type LocationType = (typeof LOCATION_TYPES)[number];

export const SiteInputSchema = z.object({
  code: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/),
  name: z.string().trim().min(1).max(200),
  timezone: z.string().max(64).default("UTC"),
  /** Currency of inventory valuation at this site (no FX mixing). */
  currency: z.string().regex(/^[A-Z]{3}$/),
  channels: z.array(z.string()).default([]),
});
export type SiteInput = z.input<typeof SiteInputSchema>;
export interface Site extends Persisted, z.infer<typeof SiteInputSchema> {
  /** Technical in-transit location created with the site. */
  transitLocationId: string;
}

export const LocationInputSchema = z.object({
  siteId: IdSchema,
  code: z.string().regex(/^[A-Za-z0-9_.-]{1,48}$/),
  name: z.string().trim().min(1).max(200),
  type: z.enum(LOCATION_TYPES).default("STORE"),
  parentId: IdSchema.optional(),
  /** Exposed as sellable/available stock (quarantine/damaged/transit never are). */
  sellable: z.boolean().optional(),
  /** Channels allowed to see this stock (empty = all channels of the site). */
  channels: z.array(z.string()).default([]),
});
export type LocationInput = z.input<typeof LocationInputSchema>;
export interface Location extends Persisted, Omit<z.infer<typeof LocationInputSchema>, "sellable"> {
  sellable: boolean;
  active: boolean;
}

export interface Lot extends Persisted {
  variantId: string;
  lotCode: string;
  /** Typed dates: an expiry date is only set when it really is one (e.g. DOT ≠ expiry). */
  expiryDate?: string;
  manufactureDate?: string;
  /** Free typed codes (e.g. tyre DOT week/year) — never auto-mapped to expiry. */
  codes?: Record<string, string>;
  supplierId?: string;
  quality: "OK" | "QUARANTINE" | "BLOCKED";
}

export interface SerialRecord extends Persisted {
  variantId: string;
  serial: string;
  status: "IN_STOCK" | "RESERVED" | "OUT" | "QUARANTINE";
  locationId?: string;
  lotId?: string;
  lastMovementId?: string;
}

/** Balance key: dataSpace + site + location + variant + lot. */
export interface InventoryBalance extends Persisted {
  siteId: string;
  locationId: string;
  variantId: string;
  lotId: string | null;
  onHand: string;
  reserved: string;
  /** Sellable location flag snapshot (quarantine/damaged/transit = false). */
  sellable: boolean;
  lastMovementId: string | null;
  movementCount: number;
}

export const MOVEMENT_REASONS = [
  "OPENING",
  "RECEIPT",
  "SALE",
  "CONSUMPTION",
  "RETURN_RESTOCK",
  "RETURN_QUARANTINE",
  "ADJUSTMENT",
  "COUNT_ADJUSTMENT",
  "TRANSFER_OUT",
  "TRANSFER_IN",
  "TRANSFER_LOSS",
  "SCRAP",
  "WASTE",
  "QUALITY_MOVE",
  "CORRECTION",
  "IMPORT",
] as const;
export type MovementReason = (typeof MOVEMENT_REASONS)[number];

export interface UnitCostSnapshot {
  amount: string | null;
  currency: string;
  method: "WEIGHTED_AVERAGE" | "RECEIPT_PRICE" | "HISTORICAL";
  quality: "KNOWN" | "ESTIMATED" | "MISSING";
}

/** Immutable ledger entry. Never updated nor deleted; corrections are compensating movements. */
export interface StockMovement extends Persisted {
  movementId: string;
  siteId: string;
  locationId: string;
  variantId: string;
  lotId: string | null;
  serials?: string[];
  /** Signed quantity in base unit. */
  delta: string;
  reason: MovementReason;
  originRef: Ref & { lineId?: string };
  actorId: string;
  correlationId: string;
  occurredAt: string;
  unitCost: UnitCostSnapshot;
  balanceVersionAfter: number;
  onHandAfter: string;
  note?: string;
  isDemo: boolean;
}

export const RESERVATION_STATES = ["ACTIVE", "PARTIALLY_CONSUMED", "CONSUMED", "RELEASED", "EXPIRED"] as const;
export type ReservationState = (typeof RESERVATION_STATES)[number];

export interface ReservationAllocation {
  allocationId: string;
  lineId: string;
  variantId: string;
  siteId: string;
  locationId: string;
  lotId: string | null;
  balanceId: string;
  quantity: string;
  consumed: string;
  released: string;
}

export interface Reservation extends Persisted {
  ownerRef: Ref;
  state: ReservationState;
  expiresAt: string | null;
  siteId: string;
  /** Requested lines; BUNDLE lines are allocated on their components, UNTRACKED lines hold no stock. */
  lines: Array<{ lineId: string; variantId: string; quantity: string; consumed: string; released: string; kind: "STOCK" | "BUNDLE" | "UNTRACKED"; perUnit?: Array<{ variantId: string; quantity: string }> }>;
  allocations: ReservationAllocation[];
  createdBy: string;
  history: Array<{ at: string; actorId: string; action: string; detail?: string }>;
}

export interface Consumption extends Persisted {
  reservationId: string | null;
  ownerRef: Ref;
  lines: Array<{ lineId: string; variantId: string; quantity: string; movementIds: string[]; linkedQuantity: string; unitCost: UnitCostSnapshot }>;
  /** Linked sale lines (a consumption line is linked once; partial links explicit). */
  links: Array<{ saleId: string; saleLineId: string; consumptionLineId: string; quantity: string }>;
  occurredAt: string;
  actorId: string;
  /** Consumed but intentionally not invoiced (authorized variance). */
  writeOffs: Array<{ consumptionLineId: string; quantity: string; reason: string; actorId: string; at: string }>;
}

export const LineSchema = z.object({
  lineId: z.string().max(64).optional(),
  variantId: IdSchema,
  quantity: PositiveQtySchema,
  locationId: IdSchema.optional(),
  lotId: IdSchema.optional(),
  serials: z.array(z.string().min(1).max(64)).max(500).optional(),
});

export const ReceiveSchema = z.object({
  siteId: IdSchema,
  locationId: IdSchema,
  receiptRef: z.string().min(1).max(128),
  supplierId: z.string().max(128).optional(),
  purchaseOrderId: IdSchema.optional(),
  lines: z
    .array(
      z.object({
        lineId: z.string().max(64).optional(),
        variantId: IdSchema,
        quantity: PositiveQtySchema,
        unit: z.string().optional(),
        unitCost: NonNegDecimalSchema.optional(),
        lot: z
          .object({
            lotCode: z.string().min(1).max(64),
            expiryDate: IsoDateSchema.optional(),
            manufactureDate: IsoDateSchema.optional(),
            codes: z.record(z.string().max(32), z.string().max(64)).optional(),
          })
          .optional(),
        serials: z.array(z.string().min(1).max(64)).max(500).optional(),
        /** Put away into quarantine (quality control pending). */
        quarantine: z.boolean().optional(),
        purchaseOrderLineId: z.string().optional(),
      }),
    )
    .min(1)
    .max(100),
  allowOverReceipt: z.boolean().default(false),
  note: z.string().max(500).optional(),
});
export type ReceiveInput = z.input<typeof ReceiveSchema>;

export interface Receipt extends Persisted {
  receiptRef: string;
  siteId: string;
  locationId: string;
  supplierId?: string;
  purchaseOrderId?: string;
  lines: Array<{ lineId: string; variantId: string; quantity: string; baseQuantity: string; unitCost: string | null; lotId: string | null; serials?: string[]; movementId: string; locationId: string }>;
  actorId: string;
  receivedAt: string;
  isDemo: boolean;
}

export const ReserveSchema = z.object({
  ownerRef: RefSchema,
  siteId: IdSchema,
  lines: z.array(LineSchema).min(1).max(100),
  /** Seconds until expiry (null = no expiry, e.g. workshop job). */
  ttlSeconds: z.number().int().min(30).max(90 * 24 * 3600).nullable().default(1800),
  channel: z.string().optional(),
});
export type ReserveInput = z.input<typeof ReserveSchema>;

export const ConsumeSchema = z.object({
  reservationId: IdSchema,
  lines: z.array(z.object({ lineId: z.string().max(64), quantity: PositiveQtySchema, serials: z.array(z.string()).optional() })).min(1).max(100),
  occurredAt: IsoDateTimeSchema.optional(),
  note: z.string().max(500).optional(),
});
export type ConsumeInput = z.input<typeof ConsumeSchema>;

export const AdjustSchema = z.object({
  siteId: IdSchema,
  locationId: IdSchema,
  variantId: IdSchema,
  lotId: IdSchema.optional(),
  delta: DecimalSchema,
  reason: z.enum(["ADJUSTMENT", "SCRAP", "WASTE", "CORRECTION", "OPENING", "QUALITY_MOVE"]),
  note: z.string().trim().min(3).max(500),
  unitCost: NonNegDecimalSchema.optional(),
});
export type AdjustInput = z.input<typeof AdjustSchema>;

export const TRANSFER_STATES = ["DRAFT", "IN_TRANSIT", "PARTIALLY_RECEIVED", "RECEIVED", "CLOSED_WITH_DISCREPANCY", "CANCELLED"] as const;
export type TransferState = (typeof TRANSFER_STATES)[number];

export interface Transfer extends Persisted {
  fromSiteId: string;
  fromLocationId: string;
  toSiteId: string;
  toLocationId: string;
  state: TransferState;
  lines: Array<{ lineId: string; variantId: string; lotId: string | null; quantity: string; shipped: string; received: string; lost: string }>;
  shipments: Array<{ lineId: string; variantId: string; lotId: string | null; quantity: string; received: string; lost: string; unitCost: UnitCostSnapshot }>;
  history: Array<{ at: string; actorId: string; action: string; detail?: string }>;
  external: boolean;
}

export const COUNT_STATES = ["OPEN", "SUBMITTED", "APPROVED", "CANCELLED"] as const;
export interface InventoryCount extends Persisted {
  siteId: string;
  locationId: string;
  blind: boolean;
  state: (typeof COUNT_STATES)[number];
  /** Expected snapshot at opening (hidden from counters in blind mode). */
  snapshot: Array<{ balanceId: string; variantId: string; lotId: string | null; expected: string; balanceVersion: number }>;
  counted: Array<{ variantId: string; lotId: string | null; quantity: string; scans: number; lastAt: string; actorId: string }>;
  review?: Array<{ variantId: string; lotId: string | null; expected: string; counted: string; variance: string; movedDuringCount: boolean; reason?: string }>;
  approvedBy?: string;
  history: Array<{ at: string; actorId: string; action: string; detail?: string }>;
}

export const PO_STATES = ["DRAFT", "APPROVED", "PARTIAL", "RECEIVED", "CANCELLED"] as const;
export type PurchaseOrderState = (typeof PO_STATES)[number];
export const PurchaseOrderInputSchema = z.object({
  supplierId: z.string().min(1).max(128),
  siteId: IdSchema,
  currency: z.string().regex(/^[A-Z]{3}$/),
  reference: z.string().max(128).optional(),
  expectedAt: IsoDateTimeSchema.optional(),
  lines: z.array(z.object({ lineId: z.string().max(64).optional(), variantId: IdSchema, quantity: PositiveQtySchema, unitCost: NonNegDecimalSchema.optional() })).min(1).max(200),
  overReceiptTolerancePercent: NonNegDecimalSchema.default("0"),
});
export type PurchaseOrderInput = z.input<typeof PurchaseOrderInputSchema>;
export interface PurchaseOrder extends Persisted, Omit<z.infer<typeof PurchaseOrderInputSchema>, "lines"> {
  state: PurchaseOrderState;
  lines: Array<{ lineId: string; variantId: string; quantity: string; received: string; unitCost?: string }>;
  history: Array<{ at: string; actorId: string; action: string; detail?: string }>;
}

export interface AvailabilityLine {
  variantId: string;
  siteId: string;
  onHand: string;
  reserved: string;
  available: string;
  /** Non-sellable stock (quarantine/damaged/transit). */
  nonSellable: string;
  requested?: string;
  sufficient?: boolean;
  byLocation: Array<{ locationId: string; lotId: string | null; onHand: string; reserved: string; available: string; sellable: boolean; expiryDate?: string }>;
  /** Bundles: computed from components. */
  computedFromComponents?: boolean;
  /** Fallbacks when insufficient (other sites the actor may see, open POs). */
  alternatives?: Array<{ siteId: string; available: string }>;
  incomingFromPurchaseOrders?: string;
  /** A lookup never guarantees stock: reserve to hold it. */
  guaranteed: false;
}

export interface CostRecord extends Persisted {
  siteId: string;
  variantId: string;
  currency: string;
  averageCost: string | null;
  quantityBasis: string;
  quality: "KNOWN" | "ESTIMATED" | "MISSING";
  method: "WEIGHTED_AVERAGE";
}

export type { Money };
