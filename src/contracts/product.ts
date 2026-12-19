import { z } from "zod";
import { ChannelSchema, CodeSchema, IdSchema, IsoDateTimeSchema, LocalizedTextSchema, NonNegDecimalSchema, PositiveQtySchema, type Persisted } from "./common.js";

export const LIFECYCLE_STATES = ["DRAFT", "ACTIVE", "SUSPENDED", "DISCONTINUED", "ARCHIVED"] as const;
export type LifecycleState = (typeof LIFECYCLE_STATES)[number];

export const PRODUCT_TYPES = ["STOCK_ITEM", "CONSUMABLE", "SERVICE", "BUNDLE"] as const;
export type ProductType = (typeof PRODUCT_TYPES)[number];

export const TRACKING_MODES = ["NONE", "LOT", "SERIAL"] as const;
export type TrackingMode = (typeof TRACKING_MODES)[number];

export const AttributeValueSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("string"), value: z.string().max(2000) }),
  z.object({ type: z.literal("number"), value: z.string().regex(/^-?\d+(\.\d+)?$/), unit: z.string().max(16).optional() }),
  z.object({ type: z.literal("boolean"), value: z.boolean() }),
  z.object({ type: z.literal("enum"), value: z.string().max(200) }),
  z.object({ type: z.literal("date"), value: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
  z.object({ type: z.literal("list"), value: z.array(z.string().max(200)).max(50) }),
]);
export type AttributeValue = z.infer<typeof AttributeValueSchema>;
export const AttributesSchema = z.record(z.string().regex(/^[a-z][a-zA-Z0-9_]{0,63}$/), AttributeValueSchema);

export const UnitSchema = z.object({
  /** Base unit code, e.g. "EA", "L", "KG", "M". */
  code: z.string().regex(/^[A-Z][A-Z0-9_]{0,15}$/),
  /** Allowed decimals for quantities in this unit (0 = integers only). */
  precision: z.number().int().min(0).max(6),
});
export type Unit = z.infer<typeof UnitSchema>;

/** Alternative unit: `factor` base units per 1 alternative unit, as an exact rational. */
export const UnitConversionSchema = z.object({
  code: z.string().regex(/^[A-Z][A-Z0-9_]{0,15}$/),
  numerator: z.number().int().positive(),
  denominator: z.number().int().positive().default(1),
  precision: z.number().int().min(0).max(6).default(0),
});
export type UnitConversion = z.infer<typeof UnitConversionSchema>;

export const ImageRefSchema = z.object({ fileId: z.string().max(200).optional(), url: z.string().url().max(2000).optional(), alt: z.string().max(200).optional() });

export const ProductInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  type: z.enum(PRODUCT_TYPES).default("STOCK_ITEM"),
  descriptions: LocalizedTextSchema.default({}),
  brand: z.string().max(120).optional(),
  manufacturer: z.string().max(120).optional(),
  categoryId: IdSchema.optional(),
  tags: z.array(z.string().trim().min(1).max(48)).max(50).default([]),
  unit: UnitSchema.default({ code: "EA", precision: 0 }),
  attributes: AttributesSchema.default({}),
  images: z.array(ImageRefSchema).max(20).default([]),
  /** CONSUMABLE only: whether stock is tracked. */
  stockTracked: z.boolean().optional(),
  /** Indicative duration for SERVICE (extensible attribute, never stock). */
  serviceDurationMinutes: z.number().int().positive().max(100000).optional(),
  /** Free reference to the external source when created from a directory suggestion. */
  sourceRef: z.object({ provider: z.string(), reference: z.string(), license: z.string().optional() }).optional(),
});
export type ProductInput = z.input<typeof ProductInputSchema>;

export interface Product extends Persisted, Omit<z.infer<typeof ProductInputSchema>, "sourceRef"> {
  tenantId: string;
  state: LifecycleState;
  /** Set once the product was referenced by a movement/sale: cannot be deleted. */
  used: boolean;
  sourceRef?: { provider: string; reference: string; license?: string };
  stateHistory: Array<{ from: LifecycleState | null; to: LifecycleState; at: string; actorId: string; reason?: string }>;
  searchTokens: string[];
}

export const BundleComponentSchema = z.object({
  variantId: IdSchema,
  quantity: PositiveQtySchema,
});

export const VariantInputSchema = z.object({
  sku: CodeSchema,
  name: z.string().trim().max(200).optional(),
  attributes: AttributesSchema.default({}),
  unitConversions: z.array(UnitConversionSchema).max(10).default([]),
  dimensionsMm: z.object({ length: NonNegDecimalSchema, width: NonNegDecimalSchema, height: NonNegDecimalSchema }).optional(),
  weightGrams: NonNegDecimalSchema.optional(),
  packaging: z.string().max(200).optional(),
  /** Configurable fiscal category key resolved by the app's TaxPolicy (no fiscal validation here). */
  fiscalCategory: z.string().max(64).default("standard"),
  tracking: z.enum(TRACKING_MODES).default("NONE"),
  activeFrom: IsoDateTimeSchema.optional(),
  activeTo: IsoDateTimeSchema.optional(),
  supplierAliases: z.array(z.object({ supplierId: z.string().max(128), code: z.string().max(64) })).max(50).default([]),
  /** BUNDLE only: exact composition. */
  components: z.array(BundleComponentSchema).max(50).optional(),
  /** Low-stock threshold (base units) used by analytics/reorder suggestions. */
  reorderPoint: NonNegDecimalSchema.optional(),
  reorderLeadTimeDays: z.number().int().min(0).max(365).optional(),
});
export type VariantInput = z.input<typeof VariantInputSchema>;

export interface Variant extends Persisted, Omit<z.infer<typeof VariantInputSchema>, "components"> {
  productId: string;
  /** Snapshot of product type for fast stock decisions. */
  productType: ProductType;
  stockTracked: boolean;
  unit: { code: string; precision: number };
  active: boolean;
  /** Versioned bundle composition. */
  composition?: { version: number; components: Array<{ variantId: string; quantity: string }> };
  searchTokens: string[];
}

export interface Category extends Persisted {
  name: string;
  parentId: string | null;
  path: string[];
}

export const CatalogInputSchema = z.object({
  code: CodeSchema,
  name: z.string().trim().min(1).max(200),
  channels: z.array(ChannelSchema).default([]),
  siteIds: z.array(IdSchema).default([]),
  filterableAttributes: z.array(z.string()).max(30).default([]),
});
export type CatalogInput = z.input<typeof CatalogInputSchema>;

export interface Catalog extends Persisted, z.infer<typeof CatalogInputSchema> {}

/** Publication of a product in a catalogue — independent from lifecycle state and availability. */
export interface CatalogEntry extends Persisted {
  catalogId: string;
  productId: string;
  published: boolean;
  visibility: "VISIBLE" | "HIDDEN";
  productGroup?: string;
  restrictions?: { channels?: string[]; siteIds?: string[] };
  publishedAt?: string;
}
