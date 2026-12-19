import { z } from "zod";
import { ChannelSchema, CurrencySchema, DecimalSchema, IdSchema, IsoDateTimeSchema, NonNegDecimalSchema, PositiveQtySchema, type Persisted } from "./common.js";

export const PricebookInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  currency: CurrencySchema,
  validFrom: IsoDateTimeSchema.optional(),
  validTo: IsoDateTimeSchema.optional(),
  channels: z.array(ChannelSchema).default([]),
  siteIds: z.array(IdSchema).default([]),
  customerSegments: z.array(z.string().max(64)).default([]),
  /** Higher wins. Equal priority between two eligible books that both price an item = ambiguity error. */
  priority: z.number().int().min(0).max(10000).default(100),
  /** Fallback book for its currency (at most one active per currency). */
  isStandard: z.boolean().default(false),
  active: z.boolean().default(true),
  visibility: z.enum(["PUBLIC", "INTERNAL"]).default("INTERNAL"),
});
export type PricebookInput = z.input<typeof PricebookInputSchema>;
export interface Pricebook extends Persisted, z.infer<typeof PricebookInputSchema> {
  revisionNote?: string;
}

export const PRICE_TYPES = ["LIST", "SALE", "COST_REFERENCE"] as const;
export type PriceType = (typeof PRICE_TYPES)[number];

export const PricebookEntryInputSchema = z.object({
  pricebookId: IdSchema,
  variantId: IdSchema,
  price: NonNegDecimalSchema,
  priceType: z.enum(PRICE_TYPES).default("LIST"),
  minQuantity: PositiveQtySchema.default("1"),
  effectiveFrom: IsoDateTimeSchema.optional(),
  effectiveTo: IsoDateTimeSchema.optional(),
  taxMode: z.enum(["INCLUSIVE", "EXCLUSIVE"]).default("INCLUSIVE"),
  /** Maximum discount a cashier may grant without override. */
  maxDiscountPercent: NonNegDecimalSchema.default("0"),
  maxDiscountAmount: NonNegDecimalSchema.optional(),
});
export type PricebookEntryInput = z.input<typeof PricebookEntryInputSchema>;
export interface PricebookEntry extends Persisted, z.infer<typeof PricebookEntryInputSchema> {
  currency: string;
  active: boolean;
}

export const DiscountSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("PERCENT"), value: NonNegDecimalSchema, reason: z.string().max(300).optional() }),
  z.object({ kind: z.literal("AMOUNT"), value: NonNegDecimalSchema, reason: z.string().max(300).optional() }),
]);
export type Discount = z.infer<typeof DiscountSchema>;

export const QuoteRequestSchema = z.object({
  pricebookId: IdSchema.optional(),
  currency: CurrencySchema,
  channel: ChannelSchema,
  siteId: IdSchema.optional(),
  customerSegment: z.string().max(64).optional(),
  /** Evaluation instant (defaults to server now). */
  at: IsoDateTimeSchema.optional(),
  lines: z
    .array(
      z.object({
        lineId: z.string().max(64).optional(),
        variantId: IdSchema,
        quantity: PositiveQtySchema,
        /** Optional alternative unit code (converted exactly to base unit). */
        unit: z.string().optional(),
        discount: DiscountSchema.optional(),
      }),
    )
    .min(1)
    .max(100),
  validForSeconds: z.number().int().min(30).max(7 * 24 * 3600).optional(),
});
export type QuoteRequest = z.input<typeof QuoteRequestSchema>;

export interface QuoteLine {
  lineId: string;
  variantId: string;
  productId: string;
  sku: string;
  name: string;
  productType: string;
  quantity: string;
  /** Quantity in base unit. */
  baseQuantity: string;
  unit: string;
  pricebookId: string;
  entryId: string;
  /** "ruleId": deterministic reference to the price rule used. */
  ruleId: string;
  priceType: string;
  taxMode: "INCLUSIVE" | "EXCLUSIVE";
  unitPrice: string;
  discount: { kind: "PERCENT" | "AMOUNT"; value: string; amount: string; reason?: string } | null;
  fiscalCategory: string;
  taxRate: string;
  net: string;
  tax: string;
  gross: string;
}

export interface Quote extends Persisted {
  quoteId: string;
  /** Monotonic per re-quote (`requote` creates version+1 under the same quoteId chain). */
  quoteVersion: number;
  currency: string;
  channel: string;
  siteId?: string;
  customerSegment?: string;
  pricedAt: string;
  expiresAt: string;
  lines: QuoteLine[];
  totals: { net: string; tax: string; gross: string; discount: string };
  taxPolicyVersion: string;
  /** Fingerprint of priced content, used to detect divergence at commit. */
  fingerprint: string;
  actorId: string;
  disclaimer: string;
}

export const PricebookEntryUpdateSchema = PricebookEntryInputSchema.partial().extend({ price: DecimalSchema.optional() });
