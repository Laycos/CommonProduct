/**
 * Authoritative server-side CommonBase StorageAdapter on the Firebase Admin
 * SDK. Same document layout and envelope as CommonBase's client
 * FirestoreAdapter (`applications/{appId}/users/{ownerId}/records/{collection}/items/{id}`),
 * but every batch runs in a Firestore transaction that re-reads each target
 * and checks its revision precondition — the Admin SDK bypasses security
 * rules, so the adapter enforces them itself.
 *
 * Firebase Admin types are structural: `firebase-admin` is NOT a dependency of
 * this package; pass `getFirestore(app)` from your server runtime. Never import
 * this module in a browser bundle.
 */
import { CommonBaseError, NamespaceManager } from "@n4a/commonbase";
import type { CommonBaseEntity, ListOptions, Page, QueryFilter, ReadOptions, Scope, StorageAdapter, WriteOp } from "@n4a/commonbase";

/* ---------- structural subset of firebase-admin/firestore ---------- */
export interface AdminSnapshot {
  readonly exists: boolean;
  readonly id: string;
  data(): Record<string, unknown> | undefined;
}
export interface AdminDocumentRef {
  readonly id: string;
  readonly path: string;
  get(): Promise<AdminSnapshot>;
}
export interface AdminQuery {
  where(field: unknown, op: string, value: unknown): AdminQuery;
  orderBy(field: unknown, direction?: "asc" | "desc"): AdminQuery;
  startAfter(...values: unknown[]): AdminQuery;
  limit(n: number): AdminQuery;
  get(): Promise<{ docs: AdminSnapshot[] }>;
  count(): { get(): Promise<{ data(): { count: number } }> };
}
export interface AdminTransaction {
  get(ref: AdminDocumentRef): Promise<AdminSnapshot>;
  getAll(...refs: AdminDocumentRef[]): Promise<AdminSnapshot[]>;
  set(ref: AdminDocumentRef, data: Record<string, unknown>): unknown;
  delete(ref: AdminDocumentRef): unknown;
}
export interface AdminFirestore {
  doc(path: string): AdminDocumentRef;
  collection(path: string): AdminQuery;
  runTransaction<T>(fn: (tx: AdminTransaction) => Promise<T>, options?: { maxAttempts?: number }): Promise<T>;
  getAll(...refs: AdminDocumentRef[]): Promise<AdminSnapshot[]>;
}

export interface FirestoreAdminAdapterOptions {
  firestore: AdminFirestore;
  /** `FieldPath.documentId()` from firebase-admin/firestore. */
  documentId: unknown;
  /** `() => FieldValue.serverTimestamp()`; omitted → no server timestamp field. */
  serverTimestamp?: () => unknown;
  /** Max writes per atomic batch (Firestore limit 500). */
  maxBatchWrites?: number;
  maxAttempts?: number;
}

type AdapterCode = "REVISION_CONFLICT" | "ALREADY_EXISTS" | "INVALID_ARGUMENT" | "RESULT_LIMIT_EXCEEDED";
/** Errors are real CommonBaseErrors so CommonProducts retries conflicts exactly as with CommonBase's own adapters. */
function adapterError(code: AdapterCode, message: string, details: Record<string, unknown> = {}): CommonBaseError {
  return new CommonBaseError(code, { message, details });
}

const META: Record<string, string> = { $createdAt: "createdAt", $updatedAt: "updatedAt", $revision: "revision", $schemaVersion: "schemaVersion" };
const ENVELOPE_KEYS = ["id", "appId", "ownerId", "collection", "schemaVersion", "revision", "createdAt", "updatedAt", "migrationId", "data"] as const;

export class FirestoreAdminStorageAdapter implements StorageAdapter {
  readonly mode = "CLOUD" as const;
  private readonly fs: AdminFirestore;
  private readonly max: number;
  constructor(private readonly o: FirestoreAdminAdapterOptions) {
    this.fs = o.firestore;
    this.max = Math.min(o.maxBatchWrites ?? 500, 500);
  }

  /** Paths and id/collection validation come from CommonBase's NamespaceManager (same layout as its client FirestoreAdapter). */
  private readonly namespaces = new Map<string, NamespaceManager>();
  private ns(appId: string): NamespaceManager {
    let n = this.namespaces.get(appId);
    if (!n) this.namespaces.set(appId, (n = new NamespaceManager(appId)));
    return n;
  }
  private itemsPath(scope: Scope, collection: string): string {
    return this.ns(scope.appId).cloudItemsCollectionPath(scope.ownerId, collection);
  }
  private ref(scope: Scope, collection: string, id: string): AdminDocumentRef {
    return this.fs.doc(this.ns(scope.appId).cloudRecordPath(scope.ownerId, collection, id));
  }

  private fromSnap(s: AdminSnapshot, scope: Scope): CommonBaseEntity | null {
    if (!s.exists) return null;
    const raw = s.data() ?? {};
    const e: Record<string, unknown> = {};
    for (const k of ENVELOPE_KEYS) if (raw[k] !== undefined) e[k] = raw[k];
    if (e.id !== s.id || e.appId !== scope.appId || e.ownerId !== scope.ownerId || typeof e.revision !== "number" || typeof e.data !== "object") {
      throw adapterError("INVALID_ARGUMENT", `corrupted envelope at ${s.id}`);
    }
    return e as unknown as CommonBaseEntity;
  }
  private toDoc(e: CommonBaseEntity): Record<string, unknown> {
    const d: Record<string, unknown> = {};
    for (const k of ENVELOPE_KEYS) if (e[k] !== undefined) d[k] = e[k];
    if (this.o.serverTimestamp) d.serverUpdatedAt = this.o.serverTimestamp();
    return d;
  }
  private checkEntity(scope: Scope, e: CommonBaseEntity): void {
    if (e.appId !== scope.appId || e.ownerId !== scope.ownerId) throw adapterError("INVALID_ARGUMENT", "entity outside scope");
    if (!Number.isInteger(e.revision) || e.revision < 1) throw adapterError("INVALID_ARGUMENT", "invalid revision");
  }

  async get(scope: Scope, collection: string, id: string, _opts?: ReadOptions): Promise<CommonBaseEntity | null> {
    return this.fromSnap(await this.ref(scope, collection, id).get(), scope);
  }

  async getMany(scope: Scope, collection: string, ids: readonly string[]): Promise<Map<string, CommonBaseEntity>> {
    const out = new Map<string, CommonBaseEntity>();
    const unique = [...new Set(ids)];
    for (let i = 0; i < unique.length; i += 100) {
      const refs = unique.slice(i, i + 100).map((id) => this.ref(scope, collection, id));
      if (!refs.length) continue;
      for (const s of await this.fs.getAll(...refs)) {
        const e = this.fromSnap(s, scope);
        if (e) out.set(e.id, e);
      }
    }
    return out;
  }

  async put(scope: Scope, op: WriteOp): Promise<CommonBaseEntity> {
    await this.writeBatch(scope, [op]);
    return op.entity;
  }

  async writeBatch(scope: Scope, ops: readonly WriteOp[]): Promise<void> {
    if (!ops.length) return;
    if (ops.length > this.max) throw adapterError("RESULT_LIMIT_EXCEEDED", `batch of ${ops.length} > ${this.max}`);
    const seen = new Set<string>();
    for (const op of ops) {
      this.checkEntity(scope, op.entity);
      const k = `${op.entity.collection}/${op.entity.id}`;
      if (seen.has(k)) throw adapterError("INVALID_ARGUMENT", `duplicate target ${k} in batch`);
      seen.add(k);
    }
    const refs = ops.map((op) => this.ref(scope, op.entity.collection, op.entity.id));
    await this.fs.runTransaction(
      async (tx) => {
        // All reads before any write (Firestore transaction rule).
        const snaps = await tx.getAll(...refs);
        ops.forEach((op, i) => {
          const cur = this.fromSnap(snaps[i]!, scope);
          const exp = op.expectedRevision;
          if (exp === null && cur) throw adapterError("ALREADY_EXISTS", `${op.entity.collection}/${op.entity.id} exists`, { id: op.entity.id });
          if (typeof exp === "number") {
            if (!cur) throw adapterError("REVISION_CONFLICT", `${op.entity.collection}/${op.entity.id} missing`, { id: op.entity.id, expected: exp });
            if (cur.revision !== exp) throw adapterError("REVISION_CONFLICT", `${op.entity.collection}/${op.entity.id} changed`, { id: op.entity.id, expected: exp, actual: cur.revision });
            if (op.entity.revision !== exp + 1) throw adapterError("INVALID_ARGUMENT", "revision must be expected+1");
          }
        });
        ops.forEach((op, i) => tx.set(refs[i]!, this.toDoc(op.entity)));
      },
      { maxAttempts: this.o.maxAttempts ?? 5 },
    );
  }

  async delete(scope: Scope, collection: string, id: string): Promise<void> {
    const ref = this.ref(scope, collection, id);
    await this.fs.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      if (s.exists) tx.delete(ref);
    });
  }

  private field(f: string): unknown {
    if (f === "$id") return this.o.documentId;
    return META[f] ?? `data.${f}`;
  }

  private query(scope: Scope, collection: string, filters: readonly QueryFilter[] = []): AdminQuery {
    let q = this.fs.collection(this.itemsPath(scope, collection));
    for (const f of filters) q = q.where(this.field(f.field), f.op, f.value);
    return q;
  }

  async list(scope: Scope, collection: string, options: Required<Pick<ListOptions, "limit">> & ListOptions): Promise<Page<CommonBaseEntity>> {
    const sort = { field: options.orderBy?.field ?? "$id", direction: options.orderBy?.direction ?? "asc" } as const;
    let q = this.query(scope, collection, options.filters);
    if (sort.field !== "$id") q = q.orderBy(this.field(sort.field), sort.direction);
    q = q.orderBy(this.o.documentId, sort.direction);
    if (options.cursor) {
      const c = decodeCursor(options.cursor, `${sort.field}:${sort.direction}`);
      q = sort.field === "$id" ? q.startAfter(c.id) : q.startAfter(c.v, c.id);
    }
    const snap = await q.limit(options.limit + 1).get();
    const all = snap.docs.map((d) => this.fromSnap(d, scope)!).filter(Boolean);
    const items = all.slice(0, options.limit);
    const last = items[items.length - 1];
    return { items, nextCursor: all.length > options.limit && last ? encodeCursor(last, sort.field, sort.direction) : null };
  }

  async count(scope: Scope, collection: string, filters: readonly QueryFilter[] = []): Promise<number> {
    const r = await this.query(scope, collection, filters).count().get();
    return r.data().count;
  }
}

function valueAt(e: CommonBaseEntity, field: string): unknown {
  if (field === "$id") return e.id;
  if (field.startsWith("$")) return (e as unknown as Record<string, unknown>)[META[field] ?? ""];
  return field.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), e.data);
}
/** Same opaque cursor format as CommonBase adapters ({v,id,f} base64 JSON). */
function encodeCursor(e: CommonBaseEntity, field: string, dir: string): string {
  return Buffer.from(JSON.stringify({ v: valueAt(e, field) ?? null, id: e.id, f: `${field}:${dir}` }), "utf8").toString("base64");
}
function decodeCursor(c: string, f: string): { v: unknown; id: string } {
  try {
    const p = JSON.parse(Buffer.from(c, "base64").toString("utf8")) as { v: unknown; id: string; f: string };
    if (typeof p.id !== "string" || p.f !== f) throw new Error("mismatch");
    return p;
  } catch {
    throw adapterError("INVALID_ARGUMENT", "Invalid or mismatched pagination cursor");
  }
}
