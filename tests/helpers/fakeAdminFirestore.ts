/**
 * Minimal in-memory implementation of the Firebase Admin Firestore subset used
 * by FirestoreAdminStorageAdapter (doc/collection/query/count/getAll and
 * optimistic transactions that abort when a read document changed). Test
 * double only: it is NOT the Firestore emulator.
 */
import type { AdminDocumentRef, AdminFirestore, AdminQuery, AdminSnapshot, AdminTransaction } from "../../src/server/index.js";

export const DOC_ID = { __docId: true };
const SERVER_TS = { __serverTs: true };

type Row = { data: Record<string, unknown>; v: number };

export function createFakeAdminFirestore() {
  const docs = new Map<string, Row>();
  let clock = 0;
  const snap = (path: string): AdminSnapshot => {
    const r = docs.get(path);
    const id = path.split("/").pop()!;
    return { exists: !!r, id, data: () => (r ? structuredClone(r.data) : undefined) };
  };
  const ref = (path: string): AdminDocumentRef => ({ id: path.split("/").pop()!, path, get: async () => snap(path) });
  const valueOf = (path: string, field: unknown): unknown => {
    if (field === DOC_ID) return path.split("/").pop();
    const d = docs.get(path)?.data;
    return String(field).split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), d);
  };
  const cmp = (a: unknown, b: unknown) => (a === b ? 0 : (a as never) < (b as never) ? -1 : 1);
  function query(col: string, wheres: Array<[unknown, string, unknown]> = [], orders: Array<[unknown, "asc" | "desc"]> = [], after: unknown[] | null = null, lim: number | null = null): AdminQuery {
    const run = () => {
      let paths = [...docs.keys()].filter((p) => p.startsWith(col + "/") && p.slice(col.length + 1).indexOf("/") === -1);
      for (const [f, op, v] of wheres) {
        paths = paths.filter((p) => {
          const x = valueOf(p, f);
          switch (op) {
            case "==": return JSON.stringify(x) === JSON.stringify(v);
            case "!=": return JSON.stringify(x) !== JSON.stringify(v);
            case "<": return cmp(x, v) < 0;
            case "<=": return cmp(x, v) <= 0;
            case ">": return cmp(x, v) > 0;
            case ">=": return cmp(x, v) >= 0;
            case "in": return (v as unknown[]).some((y) => JSON.stringify(y) === JSON.stringify(x));
            case "array-contains": return Array.isArray(x) && x.some((y) => JSON.stringify(y) === JSON.stringify(v));
            default: throw new Error(`op ${op} unsupported in fake`);
          }
        });
      }
      paths.sort((a, b) => {
        for (const [f, dir] of orders) {
          const c = cmp(valueOf(a, f), valueOf(b, f));
          if (c) return dir === "desc" ? -c : c;
        }
        return 0;
      });
      if (after) {
        paths = paths.filter((p) => {
          for (let i = 0; i < after.length; i++) {
            const [f, dir] = orders[i]!;
            const c = cmp(valueOf(p, f), after[i]);
            if (c) return dir === "desc" ? c < 0 : c > 0;
          }
          return false;
        });
      }
      if (lim !== null) paths = paths.slice(0, lim);
      return paths;
    };
    return {
      where: (f, op, v) => query(col, [...wheres, [f, op, v]], orders, after, lim),
      orderBy: (f, d = "asc") => query(col, wheres, [...orders, [f, d]], after, lim),
      startAfter: (...v) => query(col, wheres, orders, v, lim),
      limit: (n) => query(col, wheres, orders, after, n),
      get: async () => ({ docs: run().map(snap) }),
      count: () => ({ get: async () => ({ data: () => ({ count: run().length }) }) }),
    };
  }
  const fs: AdminFirestore = {
    doc: ref,
    collection: (path) => query(path),
    getAll: async (...refs) => refs.map((r) => snap(r.path)),
    async runTransaction(fn, opts) {
      const max = opts?.maxAttempts ?? 5;
      for (let attempt = 1; ; attempt++) {
        const reads = new Map<string, number>();
        const writes = new Map<string, Record<string, unknown> | null>();
        const tx: AdminTransaction = {
          get: async (r) => {
            reads.set(r.path, docs.get(r.path)?.v ?? 0);
            return snap(r.path);
          },
          getAll: async (...rs) => rs.map((r) => (reads.set(r.path, docs.get(r.path)?.v ?? 0), snap(r.path))),
          set: (r, d) => writes.set(r.path, d),
          delete: (r) => writes.set(r.path, null),
        };
        const out = await fn(tx);
        await new Promise((r) => setTimeout(r, 0)); // let concurrent transactions interleave
        const stale = [...reads].some(([p, v]) => (docs.get(p)?.v ?? 0) !== v);
        if (stale) {
          if (attempt >= max) throw Object.assign(new Error("ABORTED: too much contention"), { code: 10 });
          continue;
        }
        for (const [p, d] of writes) {
          if (d === null) docs.delete(p);
          else docs.set(p, { data: JSON.parse(JSON.stringify(d, (_k, v) => (v === SERVER_TS ? `ts-${++clock}` : v))), v: (docs.get(p)?.v ?? 0) + 1 });
        }
        return out;
      }
    },
  };
  return { fs, docs, documentId: DOC_ID, serverTimestamp: () => SERVER_TS };
}
