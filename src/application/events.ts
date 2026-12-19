import type { AuditRecord, DomainEvent, OutboxRecord } from "../contracts/events.js";
import type { Kernel } from "../infrastructure/kernel.js";
import { COLLECTIONS } from "../infrastructure/store.js";

/**
 * Durable outbox (written in the same batch as the business change) and
 * at-least-once dispatch. Consumers must deduplicate on eventId.
 */
export class EventsService {
  constructor(private readonly k: Kernel) {}

  async pending(limit = 100): Promise<OutboxRecord[]> {
    this.k.authorize("events:dispatch");
    const page = await this.k.store.list<OutboxRecord>(COLLECTIONS.outbox, { filters: [{ field: "dispatched", op: "==", value: false }], limit });
    return page.items;
  }

  /** Delivers pending events in id (time) order; marks each dispatched after the handler succeeded. */
  async dispatch(handler: (events: DomainEvent[]) => Promise<void>, limit = 100): Promise<{ dispatched: number; failed: number }> {
    const batch = (await this.pending(limit)).sort((a, b) => (a.id < b.id ? -1 : 1));
    let dispatched = 0;
    let failed = 0;
    for (const e of batch) {
      const { id: _i, version: _v, createdAt: _c, updatedAt: _u, dispatched: _d, attempts, lastError: _l, dispatchedAt: _da, ...event } = e;
      void _i; void _v; void _c; void _u; void _d; void _l; void _da;
      try {
        await handler([event as DomainEvent]);
        await this.k.store.transact(async (tx) => {
          const cur = await tx.require<OutboxRecord>(COLLECTIONS.outbox, e.id);
          if (!cur.dispatched) tx.update(COLLECTIONS.outbox, e.id, { ...cur, dispatched: true, dispatchedAt: tx.now, attempts: cur.attempts + 1 });
        });
        dispatched++;
      } catch (err) {
        failed++;
        await this.k.store.transact(async (tx) => {
          const cur = await tx.require<OutboxRecord>(COLLECTIONS.outbox, e.id);
          tx.update(COLLECTIONS.outbox, e.id, { ...cur, attempts: attempts + 1, lastError: (err instanceof Error ? err.message : "error").slice(0, 200) });
        });
        break; // keep ordering: retry later
      }
    }
    return { dispatched, failed };
  }

  /** In-process notification after commit (best effort; the outbox is the durable path). */
  subscribe(listener: (e: DomainEvent) => void): () => void {
    return this.k.onEvent(listener);
  }

  async auditTrail(target: { type: string; id: string }): Promise<AuditRecord[]> {
    this.k.authorize("audit:read");
    const all = await this.k.store.all<AuditRecord>(COLLECTIONS.audit, [{ field: "target.id", op: "==", value: target.id }], 5000);
    return all.filter((a) => a.target.type === target.type).sort((a, b) => (a.id < b.id ? -1 : 1));
  }
}
