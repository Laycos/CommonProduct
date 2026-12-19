/**
 * Server-only entry point (`@n4a/common-products/server`). Contains the
 * authoritative CommonBase adapter for Firebase Admin and the helper building
 * a live CommonProducts instance from a verified server-side actor context.
 * Never import from client components.
 */
import { createCommonProducts, type CommonProducts } from "../application/index.js";
import type { CommonProductsConfig } from "../infrastructure/kernel.js";
import { FirestoreAdminStorageAdapter, type FirestoreAdminAdapterOptions } from "./firestoreAdmin.js";

export * from "./firestoreAdmin.js";

/**
 * Live CommonProducts on Firebase Admin. `context` MUST come from the
 * verified session (never from request bodies). Data spaces map to CommonBase
 * scope owners `ds_{dataSpaceId}` so they never collide with end-user uids.
 */
export function createServerCommonProducts(
  options: FirestoreAdminAdapterOptions & { appId: string } & Omit<CommonProductsConfig, "base" | "mode">,
): CommonProducts {
  const { firestore, documentId, serverTimestamp, maxBatchWrites, maxAttempts, appId, ...rest } = options;
  const adapter = new FirestoreAdminStorageAdapter({ firestore, documentId, ...(serverTimestamp ? { serverTimestamp } : {}), ...(maxBatchWrites ? { maxBatchWrites } : {}), ...(maxAttempts ? { maxAttempts } : {}) });
  return createCommonProducts({
    ...rest,
    mode: "live",
    base: { adapter, appId, authoritative: true, label: "firestore-admin", ownerIdFor: (ds) => `ds_${ds}`, maxBatchWrites: Math.min(maxBatchWrites ?? 450, 450) },
  });
}
