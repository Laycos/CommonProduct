import { describe, expect, it } from "vitest";
import { isProductError } from "../src/index.js";
import { createServerCommonProducts, FirestoreAdminStorageAdapter } from "../src/server/index.js";
import { actor, FakeClock } from "../src/testing/index.js";
import { createFakeAdminFirestore } from "./helpers/fakeAdminFirestore.js";
import { item, key, shop } from "./helpers/fixtures.js";

const entity = (id: string, revision: number, ownerId = "o1") => ({ id, appId: "app-a", ownerId, collection: "things", schemaVersion: 1, revision, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", data: { n: revision } });

describe("FirestoreAdminStorageAdapter", () => {
  const scope = { appId: "app-a", ownerId: "o1" };

  it("uses CommonBase paths and envelope, adds serverUpdatedAt and strips it on read", async () => {
    const f = createFakeAdminFirestore();
    const a = new FirestoreAdminStorageAdapter({ firestore: f.fs, documentId: f.documentId, serverTimestamp: f.serverTimestamp });
    await a.writeBatch(scope, [{ entity: entity("x1", 1), expectedRevision: null }]);
    const raw = f.docs.get("applications/app-a/users/o1/records/things/items/x1")!;
    expect(raw.data.serverUpdatedAt).toMatch(/^ts-/);
    const got = await a.get(scope, "things", "x1");
    expect(got).toEqual(entity("x1", 1));
  });

  it("enforces revision preconditions atomically (all-or-nothing)", async () => {
    const f = createFakeAdminFirestore();
    const a = new FirestoreAdminStorageAdapter({ firestore: f.fs, documentId: f.documentId });
    await a.writeBatch(scope, [{ entity: entity("x1", 1), expectedRevision: null }]);
    await expect(a.writeBatch(scope, [{ entity: entity("x2", 1), expectedRevision: null }, { entity: entity("x1", 1), expectedRevision: null }])).rejects.toMatchObject({ code: "ALREADY_EXISTS" });
    expect(await a.get(scope, "things", "x2")).toBeNull();
    await expect(a.writeBatch(scope, [{ entity: entity("x1", 3), expectedRevision: 2 }])).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    await a.writeBatch(scope, [{ entity: entity("x1", 2), expectedRevision: 1 }]);
    expect((await a.get(scope, "things", "x1"))?.revision).toBe(2);
    await expect(a.writeBatch(scope, [{ entity: entity("x9", 1, "intruder"), expectedRevision: null }])).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("paginates with CommonBase-compatible cursors", async () => {
    const f = createFakeAdminFirestore();
    const a = new FirestoreAdminStorageAdapter({ firestore: f.fs, documentId: f.documentId });
    await a.writeBatch(scope, ["a", "b", "c", "d", "e"].map((id) => ({ entity: entity(id, 1), expectedRevision: null as null })));
    const p1 = await a.list(scope, "things", { limit: 2, orderBy: { field: "$id", direction: "desc" } });
    expect(p1.items.map((e) => e.id)).toEqual(["e", "d"]);
    const p2 = await a.list(scope, "things", { limit: 2, orderBy: { field: "$id", direction: "desc" }, cursor: p1.nextCursor });
    expect(p2.items.map((e) => e.id)).toEqual(["c", "b"]);
    expect(await a.count(scope, "things")).toBe(5);
  });
});

describe("CommonProducts live on the server adapter", () => {
  it("end-to-end: last-unit race on the authoritative store, one sale only", async () => {
    const f = createFakeAdminFirestore();
    const clock = new FakeClock();
    const make = (actorId: string) =>
      createServerCommonProducts({ firestore: f.fs, documentId: f.documentId, serverTimestamp: f.serverTimestamp, appId: "test-app", clock, context: actor({ actorId }), currencies: { EUR: 2 } });
    const cp = make("admin");
    expect(cp.isDemo).toBe(false);
    const s = await shop({ world: { base: cp.kernel.config.base, clock, as: () => cp } });
    const { variant } = await item(s, { sku: "SRV", ean: "4006381333931", price: "25", stock: "1", cost: "10" });
    expect([...f.docs.keys()].some((p) => p.startsWith("applications/test-app/users/ds_space-a/records/cp_movements/items/"))).toBe(true);
    const [c1, c2] = [make("c1"), make("c2")];
    const q1 = await c1.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ lineId: "l", variantId: variant.id, quantity: "1" }] });
    const q2 = await c2.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ lineId: "l", variantId: variant.id, quantity: "1" }] });
    const r = await Promise.allSettled([
      c1.sales.commit({ quoteId: q1.quoteId, quoteVersion: 1, siteId: s.siteId, channel: "POS", lines: [{ quoteLineId: "l" }] }, { idempotencyKey: key() }),
      c2.sales.commit({ quoteId: q2.quoteId, quoteVersion: 1, siteId: s.siteId, channel: "POS", lines: [{ quoteLineId: "l" }] }, { idempotencyKey: key() }),
    ]);
    expect(r.filter((x) => x.status === "fulfilled").length).toBe(1);
    const rej = r.find((x) => x.status === "rejected") as PromiseRejectedResult;
    expect(isProductError(rej.reason) ? rej.reason.code : rej.reason).toBe("INSUFFICIENT_STOCK");
    expect((await cp.inventory.reconcile({ siteId: s.siteId })).discrepancies).toEqual([]);
    expect((await cp.barcode.resolve("4006381333931")).match?.variantId).toBe(variant.id);
  });
});
