/**
 * Common product directory ("annuaire commun"): a CommonProducts data space
 * holding published, non-authoritative product identities (GTIN, name, brand,
 * category, images, attributes) shared across N4A apps. Read access requires
 * an explicit `directory:read` grant in the actor context.
 */
import type { CommandOptions } from "../../contracts/common.js";
import type { DirectoryEntry, DirectorySuggestion } from "../../contracts/barcode.js";
import { ProductError } from "../../contracts/errors.js";
import { keyId } from "../../domain/hash.js";
import { classifyCode, type ClassifiedCode } from "../../domain/scan.js";
import type { Kernel } from "../../infrastructure/kernel.js";
import { COLLECTIONS, DataSpaceStore } from "../../infrastructure/store.js";
import type { CommonBaseBinding, ProductDirectoryProvider } from "../../ports/index.js";

export const directoryEntryId = (canonical: string) => keyId("dir", canonical);

export class CommonDirectoryProvider implements ProductDirectoryProvider {
  readonly kind = "COMMON_DIRECTORY" as const;
  readonly timeoutMs = 1500;
  private readonly store: DataSpaceStore;
  constructor(
    binding: CommonBaseBinding,
    readonly dataSpaceId: string,
    readonly name = "n4a-common-directory",
  ) {
    this.store = new DataSpaceStore(binding, dataSpaceId, () => new Date());
  }
  supports(code: ClassifiedCode): boolean {
    return code.scheme === "GTIN" || code.scheme === "GS1_ELEMENT_STRING" || code.scheme === "GS1_DIGITAL_LINK";
  }
  async lookup(code: ClassifiedCode): Promise<DirectorySuggestion[]> {
    const e = await this.store.get<DirectoryEntry>(COLLECTIONS.directory, directoryEntryId(code.canonical));
    if (!e || e.status !== "PUBLISHED") return [];
    return [
      {
        provider: this.name,
        providerKind: "COMMON_DIRECTORY",
        reference: e.id,
        ...(e.gtin14 ? { gtin14: e.gtin14 } : {}),
        name: e.name,
        ...(e.brand ? { brand: e.brand } : {}),
        ...(e.categoryPath ? { categoryPath: e.categoryPath } : {}),
        ...(e.description ? { description: e.description } : {}),
        ...(e.imageUrls ? { imageUrls: e.imageUrls } : {}),
        ...(e.attributes ? { attributes: e.attributes } : {}),
        confidence: 0.9,
        ...(e.license ? { license: e.license } : {}),
        ...(e.attribution ? { attribution: e.attribution } : {}),
        fetchedAt: new Date().toISOString(),
        authoritative: false,
      },
    ];
  }
}

/** Curation of the common directory (actor's data space must be the directory space). */
export class DirectoryService {
  constructor(private readonly k: Kernel) {}

  async publish(
    entry: { code: string; name: string; brand?: string; categoryPath?: string[]; description?: string; imageUrls?: string[]; attributes?: Record<string, string>; license?: string; attribution?: string },
    opts: CommandOptions = {},
  ): Promise<DirectoryEntry> {
    this.k.authorize("catalog:write");
    const code = classifyCode(entry.code);
    if (!code.gtin14) throw new ProductError("INVALID_BARCODE", { message: "the common directory only holds valid GTINs" });
    if (code.restrictedCirculation) throw new ProductError("INVALID_BARCODE", { message: "restricted circulation numbers are not global" });
    return this.k.command("directory.publish", opts.idempotencyKey, entry, async (tx) => {
      const id = directoryEntryId(code.canonical);
      const cur = await tx.get<DirectoryEntry>(COLLECTIONS.directory, id);
      const { code: _c, ...rest } = entry;
      void _c;
      const rec = { ...rest, id, dataSpaceId: this.k.ctx.dataSpaceId, canonical: code.canonical, gtin14: code.gtin14, contributedBy: this.k.actorId, status: "PUBLISHED" as const };
      return (cur ? tx.update(COLLECTIONS.directory, id, { ...cur, ...rec }) : tx.create(COLLECTIONS.directory, id, rec)) as DirectoryEntry;
    });
  }

  async withdraw(code: string, opts: CommandOptions = {}): Promise<DirectoryEntry> {
    this.k.authorize("catalog:write");
    const c = classifyCode(code);
    return this.k.command("directory.withdraw", opts.idempotencyKey, { code }, async (tx) => {
      const id = directoryEntryId(c.canonical);
      const cur = await tx.require<DirectoryEntry>(COLLECTIONS.directory, id, "directory entry");
      return tx.update(COLLECTIONS.directory, id, { ...cur, status: "WITHDRAWN" as const });
    });
  }
}
