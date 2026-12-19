import { ProductError, type ProductErrorCode } from "../contracts/errors.js";
import { keyId } from "../domain/hash.js";
import { COLLECTIONS, type UnitOfWork } from "./store.js";

interface UniqueKey {
  kind: string;
  value: string;
  ownerId: string;
  released: boolean;
}

/**
 * Atomic uniqueness claim inside a unit of work: deterministic key document
 * created (or re-claimed after release) in the same batch as the owner record.
 */
export async function claimUnique(tx: UnitOfWork, kind: string, value: string, ownerId: string, conflictCode: ProductErrorCode): Promise<void> {
  const id = keyId("uk", kind, value);
  const cur = await tx.get<UniqueKey>(COLLECTIONS.uniqueKeys, id);
  if (cur && !cur.released && cur.ownerId !== ownerId) {
    throw new ProductError(conflictCode, { message: `${kind} "${value}" is already used`, details: { kind, value, ownerId: cur.ownerId } });
  }
  if (!cur) tx.create(COLLECTIONS.uniqueKeys, id, { kind, value, ownerId, released: false });
  else if (cur.released || cur.ownerId !== ownerId) tx.update(COLLECTIONS.uniqueKeys, id, { kind, value, ownerId, released: false });
}

export async function releaseUnique(tx: UnitOfWork, kind: string, value: string, ownerId: string): Promise<void> {
  const id = keyId("uk", kind, value);
  const cur = await tx.get<UniqueKey>(COLLECTIONS.uniqueKeys, id);
  if (cur && cur.ownerId === ownerId && !cur.released) tx.update(COLLECTIONS.uniqueKeys, id, { ...cur, released: true });
}

export async function lookupUnique(tx: Pick<UnitOfWork, "get">, kind: string, value: string): Promise<string | null> {
  const cur = await tx.get<UniqueKey>(COLLECTIONS.uniqueKeys, keyId("uk", kind, value));
  return cur && !cur.released ? cur.ownerId : null;
}

export const skuKey = (sku: string): string => sku.trim().toUpperCase();
