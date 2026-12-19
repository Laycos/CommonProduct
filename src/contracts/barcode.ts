import { z } from "zod";
import { IdSchema, type Persisted } from "./common.js";
import type { ClassifiedCode, ScanSource, Symbology } from "../domain/scan.js";

export const BARCODE_ROLES = ["PRIMARY", "SECONDARY", "SUPPLIER", "INTERNAL", "PACKAGE", "LEGACY"] as const;
export type BarcodeRole = (typeof BARCODE_ROLES)[number];

export const BarcodeAddSchema = z.object({
  variantId: IdSchema,
  code: z.string().min(1).max(512),
  role: z.enum(BARCODE_ROLES).default("SECONDARY"),
  primary: z.boolean().default(false),
  /** Package code: how many base units one scan represents (e.g. carton of 12). */
  packQuantity: z.string().regex(/^\d+(\.\d+)?$/).default("1"),
  source: z.enum(["MANUAL", "SCAN", "IMPORT", "SUPPLIER", "GENERATED", "DIRECTORY"]).default("MANUAL"),
  supplierId: z.string().max(128).optional(),
  symbology: z.string().optional(),
});
export type BarcodeAddInput = z.input<typeof BarcodeAddSchema>;

export interface BarcodeRecord extends Persisted {
  variantId: string;
  productId: string;
  raw: string;
  normalized: string;
  canonical: string;
  scheme: ClassifiedCode["scheme"];
  symbology?: string;
  role: BarcodeRole;
  primary: boolean;
  packQuantity: string;
  source: string;
  supplierId?: string;
  status: "ACTIVE" | "RETIRED";
  history: Array<{ at: string; actorId: string; action: string; detail?: string }>;
}

export interface ScanEvent {
  raw: string;
  source: ScanSource;
  /** Epoch ms when the scan was received. */
  at: number;
  symbology?: Symbology;
  /** Monotonic sequence: two identical scans have two different sequence numbers. */
  seq: number;
}

export type ResolvePurpose = "LOOKUP" | "RECEIVING" | "SALE" | "COUNT" | "TRANSFER";

export const ResolveRequestSchema = z.object({
  code: z.string().min(1).max(512),
  purpose: z.enum(["LOOKUP", "RECEIVING", "SALE", "COUNT", "TRANSFER"]).default("LOOKUP"),
  symbology: z.string().optional(),
  /** Choose among candidates of an ambiguous code by role. */
  preferRole: z.enum(BARCODE_ROLES).optional(),
  /** Search shared/common directories when not found internally. */
  searchDirectories: z.boolean().default(true),
  /** Allow external (third-party) directory providers (requires permission). */
  allowExternal: z.boolean().default(true),
});
export type ResolveRequest = z.input<typeof ResolveRequestSchema>;

export interface ResolvedMatch {
  variantId: string;
  productId: string;
  sku: string;
  name: string;
  productState: string;
  productType: string;
  role: BarcodeRole | "SKU";
  packQuantity: string;
  barcodeId?: string;
  /** Where the match was found: own barcode index, SKU, supplier alias, or a granted shared data space. */
  matchedBy: "BARCODE" | "SKU" | "SUPPLIER_ALIAS";
  dataSpaceId: string;
  sellable: boolean;
}

/** Non-authoritative product information from a directory (never price/cost/tax/stock). */
export interface DirectorySuggestion {
  provider: string;
  providerKind: "COMMON_DIRECTORY" | "SHARED_DATASPACE" | "EXTERNAL";
  reference: string;
  gtin14?: string;
  name?: string;
  brand?: string;
  categoryPath?: string[];
  description?: string;
  imageUrls?: string[];
  attributes?: Record<string, string>;
  /** 0..1 heuristic confidence from the provider (not a guarantee). */
  confidence: number;
  license?: string;
  attribution?: string;
  fetchedAt: string;
  authoritative: false;
}

export type ResolveStatus = "RESOLVED" | "AMBIGUOUS" | "UNKNOWN" | "INVALID";

export interface ResolveResult {
  status: ResolveStatus;
  code: ClassifiedCode | null;
  match?: ResolvedMatch;
  candidates?: ResolvedMatch[];
  /** UNKNOWN: suggestions from common directories / providers, to be confirmed by an operator. */
  suggestions: DirectorySuggestion[];
  /** Actions the actor may take next (never automatic creation/sale). */
  allowedActions: Array<"CREATE_DRAFT" | "LINK_TO_EXISTING" | "MANUAL_SEARCH" | "CHOOSE_CANDIDATE">;
  /** Traceability: which sources were consulted and their outcome. */
  searched: Array<{ source: string; outcome: "HIT" | "MISS" | "ERROR" | "SKIPPED"; detail?: string; ms?: number }>;
  /** GS1 extras (lot, expiry, serial) decoded from the scan. */
  lot?: string;
  serial?: string;
  expiryDate?: string;
}

/** Shared common directory entry (N4A common product directory data space). */
export interface DirectoryEntry extends Persisted {
  canonical: string;
  gtin14?: string;
  name: string;
  brand?: string;
  categoryPath?: string[];
  description?: string;
  imageUrls?: string[];
  attributes?: Record<string, string>;
  license?: string;
  attribution?: string;
  contributedBy?: string;
  status: "PUBLISHED" | "WITHDRAWN";
}
