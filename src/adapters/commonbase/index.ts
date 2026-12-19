/**
 * CommonBase bindings. CommonProducts persists through CommonBase's
 * `StorageAdapter` port; this module builds the binding for each runtime.
 */
import { LocalStorageAdapter, NamespaceManager, type CommonBaseClient, type KeyValueStorage, type StorageAdapter } from "@n4a/commonbase";
import type { CommonBaseBinding } from "../../ports/index.js";
import { ProductError } from "../../contracts/errors.js";
import { sha256Hex } from "../../domain/hash.js";

const OWNER = /^[A-Za-z0-9_-]{1,64}$/;
/** One CommonBase owner per (local profile, data space): data spaces never share records. */
export function localOwnerId(profileId: string, dataSpaceId: string): string {
  const plain = `${profileId}_${dataSpaceId}`;
  return OWNER.test(plain) ? plain : `${profileId.slice(0, 30)}_${sha256Hex(dataSpaceId).slice(0, 32)}`;
}

/** Map-backed Web Storage (server-side memory, tests, demos). */
export class MemoryKeyValueStorage implements KeyValueStorage {
  private readonly m = new Map<string, string>();
  get length(): number {
    return this.m.size;
  }
  key(i: number): string | null {
    return [...this.m.keys()][i] ?? null;
  }
  getItem(k: string): string | null {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  setItem(k: string, v: string): void {
    this.m.set(k, String(v));
  }
  removeItem(k: string): void {
    this.m.delete(k);
  }
  clear(): void {
    this.m.clear();
  }
}

/**
 * Binding on an arbitrary CommonBase StorageAdapter. Mark it authoritative
 * ONLY for a trusted server-side adapter with atomic conditional batches.
 */
export function bindStorageAdapter(adapter: StorageAdapter, options: { appId: string; authoritative: boolean; label?: string; ownerIdFor?: (dataSpaceId: string) => string; maxBatchWrites?: number }): CommonBaseBinding {
  return { adapter, ...options };
}

/**
 * Browser binding on a CommonBase client in LOCAL mode (LocalStorage). Never
 * authoritative: CommonProducts runs in demo mode (drafts, cache, demo sales).
 */
export function bindCommonBaseLocal(client: CommonBaseClient, options: { label?: string } = {}): CommonBaseBinding {
  return {
    adapter: client.local,
    appId: client.appId,
    authoritative: false,
    label: options.label ?? "commonbase-local",
    // LocalStorage scopes are per local profile; each data space gets its own owner under it.
    ownerIdFor: (dataSpaceId) => {
      const profile = client.getState().localProfileId;
      if (!profile) throw new ProductError("STORAGE_ERROR", { message: "CommonBase is not initialised (call client.init() first)" });
      return localOwnerId(profile, dataSpaceId);
    },
  };
}

/**
 * Browser binding on CommonBase CLOUD (client Firestore SDK). Scope owner is
 * the signed-in uid (CommonBase rules), so the data space is personal. Never
 * authoritative: a browser can't be the ledger of record.
 */
export async function bindCommonBaseCloud(client: CommonBaseClient, options: { dataSpaceId: string }): Promise<CommonBaseBinding> {
  const cloud = await client.ensureCloud();
  const user = cloud.auth.currentUser();
  if (!user) throw new Error("CommonBase cloud requires a signed-in user");
  return {
    adapter: cloud.adapter,
    appId: client.appId,
    authoritative: false,
    label: "commonbase-cloud-client",
    // CommonBase rules only allow the signed-in uid's records: exactly one data space maps onto it.
    ownerIdFor: (dataSpaceId) => {
      if (dataSpaceId !== options.dataSpaceId) throw new ProductError("CROSS_SCOPE_DENIED", { details: { dataSpaceId } });
      return user.uid;
    },
  };
}

/**
 * In-process CommonBase store (real CommonBase LocalStorageAdapter over a Map).
 * Atomic within one JS process. Use for tests, the playground and
 * single-process demos — not for multi-instance production.
 */
export function createInMemoryCommonBase(options: { appId: string; authoritative?: boolean; storage?: KeyValueStorage }): CommonBaseBinding & { storage: KeyValueStorage } {
  const storage = options.storage ?? new MemoryKeyValueStorage();
  const adapter = new LocalStorageAdapter({ namespace: new NamespaceManager(options.appId), storage });
  return { adapter, appId: options.appId, authoritative: options.authoritative ?? false, label: "commonbase-memory", storage };
}
