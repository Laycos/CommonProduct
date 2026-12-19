import { z } from "zod";

/** Contract version of every DTO/event in this package (SemVer major of the wire format). */
export const CONTRACT_VERSION = 1 as const;

export const IdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, "invalid id");
export const CodeSchema = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._\-/]*$/, "invalid code");
export const CurrencySchema = z.string().regex(/^[A-Z]{3}$/, "ISO 4217 code expected");
export const DecimalSchema = z.string().regex(/^-?\d+(\.\d+)?$/, "decimal string expected");
export const NonNegDecimalSchema = z.string().regex(/^\d+(\.\d+)?$/, "non-negative decimal string expected");
export const PositiveQtySchema = NonNegDecimalSchema.refine((v) => /[1-9]/.test(v), "quantity must be > 0");
export const IsoDateTimeSchema = z.string().datetime({ offset: true });
export const IsoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const ChannelSchema = z.string().regex(/^[A-Z][A-Z0-9_]{1,31}$/);
export const DEFAULT_CHANNELS = ["POS", "WEB", "WORKSHOP", "WHOLESALE"] as const;
export const LocaleSchema = z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/);
export const LocalizedTextSchema = z.record(LocaleSchema, z.string().max(10000));
export const IdempotencyKeySchema = z.string().min(8).max(200).regex(/^[\x21-\x7e]+$/);

export const MoneySchema = z.object({ amount: DecimalSchema, currency: CurrencySchema });
export type Money = z.infer<typeof MoneySchema>;

export const RefSchema = z.object({ type: z.string().min(1).max(64), id: z.string().min(1).max(200) });
export type Ref = z.infer<typeof RefSchema>;

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export const PageRequestSchema = z.object({ limit: z.number().int().min(1).max(500).optional(), cursor: z.string().nullable().optional() });
export type PageRequest = z.infer<typeof PageRequestSchema>;

/** Common fields of persisted CommonProducts records (besides the CommonBase envelope). */
export interface Persisted {
  id: string;
  dataSpaceId: string;
  /** CommonBase revision (optimistic concurrency token exposed to callers as `version`). */
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface CommandOptions {
  idempotencyKey?: string;
  /** Expected version for optimistic concurrency on updates. */
  expectedVersion?: number;
  /** Free-text justification, mandatory for some commands (adjustments, overrides). */
  reason?: string;
}
