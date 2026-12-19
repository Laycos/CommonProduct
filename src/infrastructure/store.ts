/**
 * Persistence on top of CommonBase.
 *
 * Every CommonProducts record is a CommonBase entity envelope stored in the
 * consuming app's namespace (appId) under a scope owner derived from the
 * data space. Multi-document invariants (ledger + balance, sale + movements +
 * idempotency + outbox) are committed with ONE `StorageAdapter.writeBatch`
 * call whose operations carry revision preconditions — CommonBase applies it
 * all-or-nothing and rejects it on a concurrent change (REVISION_CONFLICT /
 * ALREADY_EXISTS). The unit of work retries from fresh reads.
 */
import { deserializeData, isCommonBaseError, serializeData } from "@n4a/commonbase";
import type { CommonBaseEntity, QueryFilter, Scope, SortSpec, WriteOp } from "@n4a/commonbase";
import { ProductError } from "../contracts/errors.js";
import type { CommonBaseBinding } from "../ports/index.js";

export const COLLECTIONS = {
  products: "cp_products",
  variants: "cp_variants",
  categories: "cp_categories",
  catalogs: "cp_catalogs",
  catalogEntries: "cp_catalog_entries",
  barcodes: "cp_barcodes",
  uniqueKeys: "cp_unique_keys",
  pricebooks: "cp_pricebooks",
  priceEntries: "cp_price_entries",
  quotes: "cp_quotes",
  sites: "cp_sites",
  locations: "cp_locations",
  balances: "cp_balances",
  movements: "cp_movements",
  lots: "cp_lots",
  serials: "cp_serials",
  costs: "cp_costs",
  reservations: "cp_reservations",
  consumptions: "cp_consumptions",
  receipts: "cp_receipts",
  purchaseOrders: "cp_purchase_orders",
  transfers: "cp_transfers",
  counts: "cp_counts",
  sales: "cp_sales",
  returns: "cp_returns",
  reconciliations: "cp_reconciliations",
  idempotency: "cp_idempotency",
  outbox: "cp_outbox",
  audit: "cp_audit",
  directory: "cp_directory",
} as const;
export type CollectionName = (typeof COLLECTIONS)[keyof typeof COLLECTIONS];

export const DATA_SCHEMA_VERSION = 1;

/** Fields reconstructed from the envelope (never stored inside `data`). */
type Meta = { id: string; version: number; createdAt: string; updatedAt: string };

export type Doc<T> = T & Meta;

function toDoc<T>(e: CommonBaseEntity): Doc<T> {
  const data = deserializeData<Record<string, unknown>>(e.data);
  return { ...(data as T), id: e.id, version: e.revision, createdAt: e.createdAt, updatedAt: e.updatedAt } as Doc<T>;
}

function stripMeta(data: Record<string, unknown>): Record<string, unknown> {
  const { id: _i, version: _v, createdAt: _c, updatedAt: _u, ...rest } = data;
  void _i;
  void _v;
  void _c;
  void _u;
  return rest;
}

function isConflict(e: unknown): boolean {
  return isCommonBaseError(e) && (e.code === "REVISION_CONFLICT" || e.code === "ALREADY_EXISTS");
}

function storageError(e: unknown, operation: string): ProductError {
  if (e instanceof ProductError) return e;
  const code = isCommonBaseError(e) ? e.code : "UNKNOWN";
  if (code === "PERMISSION_DENIED" || code === "APP_ACCESS_DENIED" || code === "AUTH_REQUIRED") {
    return new ProductError("FORBIDDEN", { message: `Storage refused ${operation} (${code})`, details: { storageCode: code }, cause: e });
  }
  return new ProductError("STORAGE_ERROR", {
    message: `Storage failure during ${operation} (${code})`,
    details: { storageCode: code },
    cause: e,
    retryable: isCommonBaseError(e) ? e.retryable : false,
  });
}

export interface ListQuery {
  filters?: QueryFilter[];
  orderBy?: SortSpec;
  limit?: number;
  cursor?: string | null;
}

/** Read access to one data space. */
export class DataSpaceStore {
  readonly scope: Scope;
  readonly maxBatch: number;
  constructor(
    readonly binding: CommonBaseBinding,
    readonly dataSpaceId: string,
    private readonly now: () => Date,
  ) {
    this.scope = { appId: binding.appId, ownerId: (binding.ownerIdFor ?? ((d) => d))(dataSpaceId) };
    this.maxBatch = Math.min(binding.maxBatchWrites ?? 450, 500);
  }

  get authoritative(): boolean {
    return this.binding.authoritative;
  }

  nowIso(): string {
    return this.now().toISOString();
  }

  async get<T>(collection: CollectionName, id: string): Promise<Doc<T> | null> {
    try {
      const e = await this.binding.adapter.get(this.scope, collection, id, { source: "server" });
      return e ? toDoc<T>(e) : null;
    } catch (err) {
      throw storageError(err, `get ${collection}`);
    }
  }

  async getEntity(collection: CollectionName, id: string): Promise<CommonBaseEntity | null> {
    try {
      return await this.binding.adapter.get(this.scope, collection, id, { source: "server" });
    } catch (err) {
      throw storageError(err, `get ${collection}`);
    }
  }

  async getMany<T>(collection: CollectionName, ids: readonly string[]): Promise<Map<string, Doc<T>>> {
    if (ids.length === 0) return new Map();
    try {
      const m = await this.binding.adapter.getMany(this.scope, collection, [...new Set(ids)], { source: "server" });
      return new Map([...m].map(([k, e]) => [k, toDoc<T>(e)]));
    } catch (err) {
      throw storageError(err, `getMany ${collection}`);
    }
  }

  async list<T>(collection: CollectionName, q: ListQuery = {}): Promise<{ items: Array<Doc<T>>; nextCursor: string | null }> {
    try {
      const page = await this.binding.adapter.list(this.scope, collection, {
        limit: Math.min(q.limit ?? 50, 500),
        ...(q.cursor ? { cursor: q.cursor } : {}),
        ...(q.orderBy ? { orderBy: q.orderBy } : {}),
        ...(q.filters?.length ? { filters: q.filters } : {}),
      });
      return { items: page.items.map((e) => toDoc<T>(e)), nextCursor: page.nextCursor };
    } catch (err) {
      throw storageError(err, `list ${collection}`);
    }
  }

  /** Bounded full scan (pages of 500). Throws above `max` to avoid silent truncation. */
  async all<T>(collection: CollectionName, filters: QueryFilter[] = [], max = 20000): Promise<Array<Doc<T>>> {
    const out: Array<Doc<T>> = [];
    let cursor: string | null = null;
    do {
      const page: { items: Array<Doc<T>>; nextCursor: string | null } = await this.list<T>(collection, { filters, limit: 500, cursor });
      out.push(...page.items);
      if (out.length > max) throw new ProductError("INVALID_ARGUMENT", { message: `Result set of ${collection} exceeds ${max}; narrow the query`, details: { collection, max } });
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  }

  async count(collection: CollectionName, filters: QueryFilter[] = []): Promise<number> {
    try {
      return await this.binding.adapter.count(this.scope, collection, filters);
    } catch (err) {
      throw storageError(err, `count ${collection}`);
    }
  }

  /**
   * Runs `fn` in an optimistic unit of work and commits its writes atomically.
   * Retries on concurrent modification; never partially applies.
   */
  async transact<R>(fn: (tx: UnitOfWork) => Promise<R>, opts: { retries?: number; label?: string } = {}): Promise<R> {
    const retries = opts.retries ?? 6;
    for (let attempt = 0; ; attempt++) {
      const tx = new UnitOfWork(this);
      const result = await fn(tx);
      const ops = tx.operations();
      if (ops.length === 0) return result;
      if (ops.length > this.maxBatch) {
        throw new ProductError("BATCH_TOO_LARGE", { message: `${ops.length} writes exceed the atomic batch limit (${this.maxBatch}); split the command`, details: { writes: ops.length } });
      }
      try {
        await this.binding.adapter.writeBatch(this.scope, ops);
        tx.committed = true;
        for (const hook of tx.commitHooks) {
          try {
            hook();
          } catch {
            /* post-commit hooks are best effort (outbox is the durable path) */
          }
        }
        return result;
      } catch (err) {
        if (isConflict(err) && attempt < retries) {
          await new Promise((r) => setTimeout(r, Math.min(5 * 2 ** attempt, 200) + Math.random() * 10));
          continue;
        }
        if (isConflict(err)) throw new ProductError("VERSION_CONFLICT", { message: `Concurrent modification (${opts.label ?? "command"})`, cause: err });
        throw storageError(err, opts.label ?? "commit");
      }
    }
  }
}

interface Tracked {
  entity: CommonBaseEntity | null;
}

/**
 * Unit of work: tracks read revisions, accumulates writes, emits WriteOps with
 * revision preconditions. Reads inside a unit of work go to the server.
 */
export class UnitOfWork {
  committed = false;
  readonly commitHooks: Array<() => void> = [];
  private readonly read = new Map<string, Tracked>();
  private readonly writes = new Map<string, WriteOp>();
  /** Deferred hooks run after the batch content is built (e.g. outbox). */
  readonly now: string;

  constructor(readonly store: DataSpaceStore) {
    this.now = store.nowIso();
  }

  private key(collection: string, id: string): string {
    return `${collection}/${id}`;
  }

  async get<T>(collection: CollectionName, id: string): Promise<Doc<T> | null> {
    const k = this.key(collection, id);
    const pending = this.writes.get(k);
    if (pending) return toDoc<T>(pending.entity);
    if (!this.read.has(k)) this.read.set(k, { entity: await this.store.getEntity(collection, id) });
    const t = this.read.get(k)!;
    return t.entity ? toDoc<T>(t.entity) : null;
  }

  async require<T>(collection: CollectionName, id: string, what: string = collection): Promise<Doc<T>> {
    const d = await this.get<T>(collection, id);
    if (!d) throw new ProductError("NOT_FOUND", { message: `${what} ${id} not found`, details: { collection, id } });
    return d;
  }

  async getMany<T>(collection: CollectionName, ids: readonly string[]): Promise<Map<string, Doc<T>>> {
    const missing = [...new Set(ids)].filter((id) => !this.read.has(this.key(collection, id)) && !this.writes.has(this.key(collection, id)));
    if (missing.length) {
      const fetched = await this.store.binding.adapter.getMany(this.store.scope, collection, missing, { source: "server" }).catch((e) => {
        throw storageError(e, `getMany ${collection}`);
      });
      for (const id of missing) this.read.set(this.key(collection, id), { entity: fetched.get(id) ?? null });
    }
    const out = new Map<string, Doc<T>>();
    for (const id of ids) {
      const d = await this.get<T>(collection, id);
      if (d) out.set(id, d);
    }
    return out;
  }

  /** Creates a new record; fails the whole batch if it already exists (uniqueness / idempotency). */
  create<T extends object>(collection: CollectionName, id: string, data: T): Doc<T> {
    const k = this.key(collection, id);
    if (this.writes.has(k)) throw new ProductError("INVALID_ARGUMENT", { message: `duplicate write ${k} in one unit of work` });
    const tracked = this.read.get(k);
    if (tracked?.entity) throw new ProductError("INVALID_ARGUMENT", { message: `${k} already exists`, details: { collection, id } });
    const entity: CommonBaseEntity = {
      id,
      appId: this.store.scope.appId,
      ownerId: this.store.scope.ownerId,
      collection,
      schemaVersion: DATA_SCHEMA_VERSION,
      revision: 1,
      createdAt: this.now,
      updatedAt: this.now,
      data: serializeData(stripMeta(data as Record<string, unknown>)) as Record<string, unknown>,
    };
    this.writes.set(k, { entity, expectedRevision: null });
    return toDoc<T>(entity);
  }

  /** Updates a record previously read in this unit of work (revision precondition = read revision). */
  update<T extends object>(collection: CollectionName, id: string, data: T): Doc<T> {
    const k = this.key(collection, id);
    const pending = this.writes.get(k);
    const base = pending?.entity ?? this.read.get(k)?.entity;
    if (!base) throw new ProductError("INVALID_ARGUMENT", { message: `update of ${k} without prior read` });
    const expected = pending ? pending.expectedRevision : base.revision;
    const entity: CommonBaseEntity = {
      ...base,
      revision: pending ? base.revision : base.revision + 1,
      updatedAt: this.now,
      data: serializeData(stripMeta(data as Record<string, unknown>)) as Record<string, unknown>,
    };
    this.writes.set(k, { entity, expectedRevision: expected });
    return toDoc<T>(entity);
  }

  /** Version the record will have after commit (for events). */
  versionOf(collection: CollectionName, id: string): number {
    return this.writes.get(this.key(collection, id))?.entity.revision ?? this.read.get(this.key(collection, id))?.entity?.revision ?? 0;
  }

  onCommit(fn: () => void): void {
    this.commitHooks.push(fn);
  }

  operations(): WriteOp[] {
    return [...this.writes.values()];
  }

  get writeCount(): number {
    return this.writes.size;
  }
}
