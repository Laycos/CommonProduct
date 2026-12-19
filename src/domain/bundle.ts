import { ProductError } from "../contracts/errors.js";
import { formatQty, parseQty, QTY_ONE } from "./decimal.js";

export type CompositionMap = ReadonlyMap<string, ReadonlyArray<{ variantId: string; quantity: string }>>;

/** Throws BUNDLE_CYCLE when `rootId` (directly or transitively) contains itself. */
export function assertNoCycle(rootId: string, components: ReadonlyArray<{ variantId: string }>, compositions: CompositionMap): void {
  const visit = (id: string, path: string[]): void => {
    if (id === rootId) throw new ProductError("BUNDLE_CYCLE", { details: { path: [...path, id] } });
    if (path.length > 8) throw new ProductError("BUNDLE_CYCLE", { message: "Bundle nesting deeper than 8 levels", details: { path } });
    for (const c of compositions.get(id) ?? []) visit(c.variantId, [...path, id]);
  };
  for (const c of components) visit(c.variantId, [rootId]);
}

/** Explodes a bundle quantity into leaf component quantities (each counted once per path). */
export function explode(variantId: string, quantity: bigint, compositions: CompositionMap, depth = 0): Map<string, bigint> {
  if (depth > 8) throw new ProductError("BUNDLE_CYCLE", { message: "Bundle nesting deeper than 8 levels" });
  const comps = compositions.get(variantId);
  const out = new Map<string, bigint>();
  if (!comps) {
    out.set(variantId, quantity);
    return out;
  }
  for (const c of comps) {
    const q = (quantity * parseQty(c.quantity)) / QTY_ONE;
    for (const [leaf, lq] of explode(c.variantId, q, compositions, depth + 1)) out.set(leaf, (out.get(leaf) ?? 0n) + lq);
  }
  return out;
}

/** Bundle availability = min over components of floor(available / per-bundle quantity), in whole bundles. */
export function bundleAvailability(perBundle: Map<string, bigint>, available: Map<string, bigint>): string {
  let min: bigint | null = null;
  for (const [id, need] of perBundle) {
    if (need <= 0n) continue;
    const n = (available.get(id) ?? 0n) / need; // whole bundles
    min = min === null || n < min ? n : min;
  }
  return formatQty((min ?? 0n) * QTY_ONE);
}
