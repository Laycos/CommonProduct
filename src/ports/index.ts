/**
 * Ports (hexagonal architecture). The core depends only on these interfaces;
 * adapters live in src/adapters (CommonBase, directories) and src/browser.
 */
import type { CommonBaseEntity, Scope, StorageAdapter } from "@n4a/commonbase";
import type { DirectorySuggestion } from "../contracts/barcode.js";
import type { DomainEvent } from "../contracts/events.js";
import type { ClassifiedCode } from "../domain/scan.js";

export type { CommonBaseEntity, Scope, StorageAdapter };

/**
 * Binding of CommonProducts onto a CommonBase persistence adapter.
 * `adapter` is any CommonBase `StorageAdapter` (LocalStorageAdapter,
 * FirestoreAdapter, or the server-side FirestoreAdminStorageAdapter shipped in
 * `@n4a/common-products/server`).
 */
export interface CommonBaseBinding {
  adapter: StorageAdapter;
  /** CommonBase application namespace (appId of the consuming app, e.g. "auto-service"). */
  appId: string;
  /** Maps a CommonProducts data space to the CommonBase scope owner. Default: identity. */
  ownerIdFor?: (dataSpaceId: string) => string;
  /**
   * True only for a trusted server-side store with atomic conditional batches
   * (ledger of record). LocalStorage / client SDK stores are NOT authoritative:
   * CommonProducts then runs in demo mode only (real sales blocked).
   */
  authoritative: boolean;
  label?: string;
  /** Max writes per atomic batch supported by the backend (Firestore: 500). */
  maxBatchWrites?: number;
}

export interface Clock {
  now(): Date;
}

export interface EventPublisher {
  publish(events: readonly DomainEvent[]): Promise<void>;
}

/** Lookup source consulted when a scanned code is not in the tenant catalogue. */
export interface ProductDirectoryProvider {
  readonly name: string;
  readonly kind: "COMMON_DIRECTORY" | "SHARED_DATASPACE" | "EXTERNAL";
  /** Timeout enforced by the resolver (ms). */
  readonly timeoutMs?: number;
  supports(code: ClassifiedCode): boolean;
  lookup(code: ClassifiedCode, ctx: { signal: AbortSignal; locale?: string }): Promise<DirectorySuggestion[]>;
}

/** Optional AI enrichment through the N4A AI Gateway SDK (never required, never authoritative). */
export interface EnrichmentPort {
  enrich(input: { name: string; brand?: string; gtin14?: string; locale: string; categoryHint?: string }, ctx: { signal: AbortSignal }): Promise<{
    descriptions?: Record<string, string>;
    attributes?: Record<string, string>;
    tags?: string[];
    model?: string;
    provenance: string;
  }>;
}

/** Tax configuration supplied by the application (country/app specific). Not a fiscal validation. */
export interface TaxPolicy {
  readonly version: string;
  rateFor(input: { fiscalCategory: string; siteId?: string; channel: string; currency: string; at: Date }): string;
}

/** Optional FX port (out of MVP): never used implicitly. */
export interface FxPort {
  rate(from: string, to: string, at: Date): Promise<{ rate: string; asOf: string; source: string }>;
}
