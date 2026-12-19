import type { Persisted } from "./common.js";

export const EVENT_TYPES = [
  "ProductCreated",
  "ProductUpdated",
  "ProductStateChanged",
  "ProductPublished",
  "BarcodeAdded",
  "BarcodeRetired",
  "PriceChanged",
  "InventoryReceived",
  "StockChanged",
  "ReservationChanged",
  "TransferChanged",
  "InventoryCountApproved",
  "ProductSaleCommitted",
  "ProductSaleCancelled",
  "ProductReturned",
  "ReconciliationCaseOpened",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/**
 * Versioned event envelope. Payload is minimal (ids + changed quantities);
 * consumers must be idempotent on `eventId` and use `aggregateVersion` to
 * discard stale updates.
 */
export interface DomainEvent<P = Record<string, unknown>> {
  eventId: string;
  type: EventType;
  schemaVersion: 1;
  dataSpaceId: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  siteId?: string;
  locationId?: string;
  occurredAt: string;
  correlationId: string;
  traceId?: string;
  actorId: string;
  payload: P;
}

export interface OutboxRecord extends Persisted, DomainEvent {
  dispatched: boolean;
  dispatchedAt?: string;
  attempts: number;
  lastError?: string;
}

export interface AuditRecord extends Persisted {
  action: string;
  actorId: string;
  target: { type: string; id: string };
  at: string;
  correlationId: string;
  /** Redacted before/after summary (no secrets, no personal data). */
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  reason?: string;
}
