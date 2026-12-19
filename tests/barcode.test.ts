import { describe, expect, it } from "vitest";
import { CommonDirectoryProvider, isProductError, openFoodFactsProvider, type ProductDirectoryProvider } from "../src/index.js";
import { createTestWorld } from "../src/testing/index.js";
import { item, key, shop } from "./helpers/fixtures.js";

const expectCode = async (p: Promise<unknown>, code: string) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(isProductError(e) ? e.code : e).toBe(code);
};

describe("barcode — add & resolve", () => {
  it("valid EAN resolves deterministically", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "A1", ean: "4006381333931" });
    const r = await s.cp.barcode.resolve("4006381333931");
    expect(r.status).toBe("RESOLVED");
    expect(r.match?.variantId).toBe(variant.id);
    expect(r.match?.sku).toBe("A1");
  });

  it("leading zero: UPC-A, EAN-13 and GTIN-14 forms resolve to the same item", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "UPC1", ean: "036000291452" });
    for (const c of ["036000291452", "0036000291452", "00036000291452"]) {
      const r = await s.cp.barcode.resolve(c);
      expect(r.status, c).toBe("RESOLVED");
      expect(r.match?.variantId).toBe(variant.id);
    }
  });

  it("invalid check digit is refused at creation, conflicts are refused", async () => {
    const s = await shop();
    const a = await item(s, { sku: "A", ean: "4006381333931" });
    const b = await item(s, { sku: "B" });
    await expectCode(s.cp.barcode.add({ variantId: b.variant.id, code: "4006381333932" }), "INVALID_BARCODE");
    await expectCode(s.cp.barcode.add({ variantId: b.variant.id, code: "4006381333931" }), "BARCODE_CONFLICT");
    // same code on the same variant again is also a conflict, never a silent duplicate
    await expectCode(s.cp.barcode.add({ variantId: a.variant.id, code: "04006381333931" }), "BARCODE_CONFLICT");
  });

  it("a code retired can be reused", async () => {
    const s = await shop();
    const a = await item(s, { sku: "A" });
    const b = await item(s, { sku: "B" });
    const bc = await s.cp.barcode.add({ variantId: a.variant.id, code: "96385074" });
    await s.cp.barcode.retire(bc.id);
    await s.cp.barcode.add({ variantId: b.variant.id, code: "96385074" });
    expect((await s.cp.barcode.resolve("96385074")).match?.variantId).toBe(b.variant.id);
  });

  it("supplier codes are scoped by supplier and resolution prefers a role", async () => {
    const s = await shop();
    const a = await item(s, { sku: "A" });
    const b = await item(s, { sku: "B" });
    await s.cp.barcode.add({ variantId: a.variant.id, code: "REF-778", role: "SUPPLIER", supplierId: "sup1" });
    await s.cp.barcode.add({ variantId: b.variant.id, code: "REF-778", role: "SUPPLIER", supplierId: "sup2" });
    const r = await s.cp.barcode.resolve("REF-778");
    expect(r.status).toBe("AMBIGUOUS");
    expect(r.candidates?.length).toBe(2);
    await expectCode(s.cp.barcode.resolveOrThrow("REF-778"), "AMBIGUOUS_BARCODE");
  });

  it("SKU typed or scanned resolves too", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "FILTRE-123" });
    const r = await s.cp.barcode.resolve("filtre-123");
    expect(r.status).toBe("RESOLVED");
    expect(r.match?.variantId).toBe(variant.id);
  });

  it("GS1-128 carries lot and expiry", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "MED", ean: "09506000134352" });
    const r = await s.cp.barcode.resolve("]C1010950600013435210ABC123\u001d17251231");
    expect(r.status).toBe("RESOLVED");
    expect(r.match?.variantId).toBe(variant.id);
    expect(r.lot).toBe("ABC123");
    expect(r.expiryDate).toBe("2025-12-31");
  });

  it("URL payloads are never followed nor accepted as product codes", async () => {
    const s = await shop();
    const r = await s.cp.barcode.resolve("https://evil.example/?x=1");
    expect(r.status).not.toBe("RESOLVED");
  });
});

describe("barcode — unknown code", () => {
  it("at reception: controlled draft, never auto-created", async () => {
    const s = await shop();
    const before = await s.cp.catalog.listProducts();
    const r = await s.cp.barcode.resolve({ code: "5901234123457", purpose: "RECEIVING" });
    expect(r.status).toBe("UNKNOWN");
    expect(r.allowedActions).toContain("CREATE_DRAFT");
    expect((await s.cp.catalog.listProducts()).items.length).toBe(before.items.length);
    await expectCode(s.cp.barcode.resolveOrThrow("5901234123457"), "UNKNOWN_BARCODE");

    const d = await s.cp.barcode.createDraftFromScan({ code: "5901234123457", sku: "NEW-1", name: "Article inconnu" }, { idempotencyKey: key() });
    expect(d.product.state).toBe("DRAFT");
    expect(d.barcode.canonical).toBe("05901234123457");
    expect(await s.cp.pricing.entriesFor(d.variants[0]!.id)).toEqual([]);
    // a DRAFT product cannot be sold
    await expectCode(
      s.cp.pricing.quote({ currency: "EUR", channel: "POS", lines: [{ variantId: d.variants[0]!.id, quantity: "1" }] }),
      "PRODUCT_NOT_SELLABLE",
    );
  });

  it("at the till a cashier cannot create a product", async () => {
    const s = await shop();
    const cashier = s.world.as({ roles: ["cashier"], actorId: "cashier-1" });
    const r = await cashier.barcode.resolve({ code: "5901234123457", purpose: "SALE" });
    expect(r.status).toBe("UNKNOWN");
    expect(r.allowedActions).not.toContain("CREATE_DRAFT");
    await expectCode(cashier.barcode.createDraftFromScan({ code: "5901234123457", sku: "X", name: "x" }), "FORBIDDEN");
  });
});

describe("barcode — internal codes", () => {
  it("generates Code 128 internal codes (never a fake EAN) that resolve back", async () => {
    const s = await shop();
    const { variant } = await item(s, { sku: "VRAC" });
    const bc = await s.cp.barcode.generateInternalCode(variant.id, { idempotencyKey: key() });
    expect(bc.scheme).toBe("INTERNAL");
    expect(bc.canonical.startsWith("N4A")).toBe(true);
    const sym = s.cp.barcode.symbolFor(bc);
    expect(sym.symbology).toBe("CODE_128");
    expect((await s.cp.barcode.resolve(bc.canonical)).match?.variantId).toBe(variant.id);
  });
});

describe("lookup chain: own space → shared spaces → common directory → external", () => {
  async function setup() {
    const world = createTestWorld();
    // common directory data space, curated by a catalog manager of that space
    const curator = world.as({ dataSpaceId: "n4a-directory", tenantId: "n4a", roles: ["catalog_manager"] });
    await curator.directory.publish({ code: "3017620422003", name: "Pâte à tartiner 400 g", brand: "Marque X", categoryPath: ["epicerie"] }, { idempotencyKey: key() });
    // partner data space sharing its catalogue
    const partner = await shop({ world, dataSpaceId: "partner-b" });
    const pv = await item(partner, { sku: "PART-9", ean: "4006381333931", price: "12" });
    return { world, partnerVariant: pv.variant };
  }

  it("searches the common directory only with an explicit grant and returns non-authoritative suggestions", async () => {
    const { world } = await setup();
    const common = new CommonDirectoryProvider(world.base, "n4a-directory");
    const noGrant = world.as({}, { directories: [common] });
    const r1 = await noGrant.barcode.resolve("3017620422003");
    expect(r1.status).toBe("UNKNOWN");
    expect(r1.suggestions).toEqual([]);
    expect(r1.searched.find((x) => x.source.includes("n4a-common-directory"))?.outcome).toBe("SKIPPED");

    const granted = world.as({ grants: [{ dataSpaceId: "n4a-directory", scopes: ["directory:read"] }] }, { directories: [common] });
    const r2 = await granted.barcode.resolve("3017620422003");
    expect(r2.status).toBe("UNKNOWN");
    expect(r2.suggestions[0]).toMatchObject({ name: "Pâte à tartiner 400 g", brand: "Marque X", authoritative: false, providerKind: "COMMON_DIRECTORY" });
    expect(r2.suggestions[0]).not.toHaveProperty("price");
    // draft from suggestion keeps provenance, never a price
    const d = await granted.barcode.createDraftFromScan({ code: "3017620422003", sku: "PAT-400", suggestion: r2.suggestions[0]! });
    expect(d.product.name).toBe("Pâte à tartiner 400 g");
    expect(d.product.sourceRef?.provider).toBe("n4a-common-directory");
    expect(d.product.state).toBe("DRAFT");
  });

  it("finds a product of a shared data space with catalog:read grant, never sellable", async () => {
    const { world, partnerVariant } = await setup();
    const own = world.as({ grants: [{ dataSpaceId: "partner-b", scopes: ["catalog:read"] }] });
    const r = await own.barcode.resolve("4006381333931");
    expect(r.status).toBe("RESOLVED");
    expect(r.match).toMatchObject({ variantId: partnerVariant.id, dataSpaceId: "partner-b", sellable: false });
    const none = world.as({});
    expect((await none.barcode.resolve("4006381333931")).status).toBe("UNKNOWN");
  });

  it("own data space wins over shared spaces", async () => {
    const { world } = await setup();
    const me = await shop({ world, dataSpaceId: "space-c" });
    const mine = await item(me, { sku: "MINE", ean: "4006381333931" });
    const cp = world.as({ dataSpaceId: "space-c", tenantId: "space-c", grants: [{ dataSpaceId: "partner-b", scopes: ["catalog:read"] }] });
    const r = await cp.barcode.resolve("4006381333931");
    expect(r.match?.variantId).toBe(mine.variant.id);
    expect(r.match?.sellable).not.toBe(false);
  });

  it("external directory: permission, restricted numbers, timeout and no personal data", async () => {
    const world = createTestWorld();
    const calls: Array<{ url: string; headers?: Record<string, string> }> = [];
    const off = openFoodFactsProvider({
      fetch: async (url, init) => {
        calls.push({ url, ...(init?.headers ? { headers: init.headers } : {}) });
        return { ok: true, status: 200, json: async () => ({ status: 1, product: { code: "5449000000996", product_name: "Soda 33cl", brands: "BrandY, Other", categories_tags: ["en:sodas"] } }) };
      },
    });
    const cashier = world.as({ roles: ["cashier"] }, { directories: [off] });
    const r0 = await cashier.barcode.resolve("5449000000996");
    expect(r0.suggestions).toEqual([]);
    expect(calls.length).toBe(0);

    const mgr = world.as({ roles: ["manager"] }, { directories: [off] });
    const r1 = await mgr.barcode.resolve("5449000000996");
    expect(r1.suggestions[0]).toMatchObject({ name: "Soda 33cl", brand: "BrandY", authoritative: false, license: expect.stringContaining("ODbL") });
    expect(calls[0]!.url).toContain("/api/v2/product/5449000000996.json");
    expect(JSON.stringify(calls[0])).not.toMatch(/space-a|tenant-a|user-1/);

    // restricted circulation (in-store, prefix 2x) never leaves the system
    await mgr.barcode.resolve("2012345678900");
    expect(calls.length).toBe(1);

    const slow: ProductDirectoryProvider = { name: "slow-dir", kind: "EXTERNAL", timeoutMs: 30, supports: () => true, lookup: () => new Promise(() => undefined) };
    const r2 = await world.as({}, { directories: [slow] }).barcode.resolve("4006381333931");
    expect(r2.status).toBe("UNKNOWN");
    expect(r2.searched.find((x) => x.source.includes("slow-dir"))?.outcome).toBe("ERROR");
  });
});
