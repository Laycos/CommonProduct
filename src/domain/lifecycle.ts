import { ProductError } from "../contracts/errors.js";
import type { LifecycleState } from "../contracts/product.js";

export const LIFECYCLE_TRANSITIONS: Readonly<Record<LifecycleState, readonly LifecycleState[]>> = {
  DRAFT: ["ACTIVE", "ARCHIVED"],
  ACTIVE: ["SUSPENDED", "DISCONTINUED"],
  SUSPENDED: ["ACTIVE", "DISCONTINUED"],
  DISCONTINUED: ["ACTIVE", "ARCHIVED"],
  ARCHIVED: ["DISCONTINUED"],
};

export function assertTransition(from: LifecycleState, to: LifecycleState): void {
  if (!LIFECYCLE_TRANSITIONS[from].includes(to)) {
    throw new ProductError("INVALID_TRANSITION", { message: `Transition ${from} → ${to} is not allowed`, details: { from, to } });
  }
}

/** Only ACTIVE products are sold or quoted. */
export const isSellable = (s: LifecycleState): boolean => s === "ACTIVE";
/** Physical receipts are possible for drafts created during receiving, and for active/suspended items. */
export const isReceivable = (s: LifecycleState): boolean => s === "DRAFT" || s === "ACTIVE" || s === "SUSPENDED";
/** Reservations/consumption for workshop jobs: active and suspended (already-promised) items. */
export const isReservable = (s: LifecycleState): boolean => s === "ACTIVE" || s === "SUSPENDED";
