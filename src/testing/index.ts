/**
 * Test helpers: an in-process CommonBase store (the real CommonBase
 * LocalStorageAdapter over a Map — not a mock), a controllable clock,
 * deterministic ids and actor fixtures.
 */
import type { ActorContextInput, Role } from "../contracts/context.js";
import { createInMemoryCommonBase } from "../adapters/commonbase/index.js";
import { createCommonProducts, type CommonProducts } from "../application/index.js";
import type { CommonProductsConfig } from "../infrastructure/kernel.js";
import type { CommonBaseBinding } from "../ports/index.js";

export { createInMemoryCommonBase, MemoryKeyValueStorage } from "../adapters/commonbase/index.js";

export class FakeClock {
  private t: number;
  constructor(start: string | Date = "2026-01-15T09:00:00.000Z") {
    this.t = new Date(start).getTime();
  }
  now(): Date {
    return new Date(this.t);
  }
  advance(ms: number): void {
    this.t += ms;
  }
  advanceSeconds(s: number): void {
    this.t += s * 1000;
  }
  set(d: string | Date): void {
    this.t = new Date(d).getTime();
  }
}

/** Deterministic id generator (prefix + zero-padded counter). */
export function sequentialIds(): (prefix: string) => string {
  let n = 0;
  return (prefix: string) => `${prefix}_${String(++n).padStart(8, "0")}`;
}

export function actor(overrides: Partial<ActorContextInput> & { roles?: Role[] } = {}): ActorContextInput {
  return {
    appId: "test-app",
    tenantId: "tenant-a",
    dataSpaceId: "space-a",
    actorId: "user-1",
    roles: ["manager"],
    siteIds: "*",
    grants: [],
    ...overrides,
  };
}

export interface TestWorld {
  base: CommonBaseBinding;
  clock: FakeClock;
  /** Build a CommonProducts instance on the shared store for any actor. */
  as(context?: Partial<ActorContextInput>, extra?: Partial<CommonProductsConfig>): CommonProducts;
}

/** Shared in-memory store + clock: create several actors/data spaces over it. */
export function createTestWorld(options: { authoritative?: boolean; appId?: string; clock?: FakeClock } = {}): TestWorld {
  const base = createInMemoryCommonBase({ appId: options.appId ?? "test-app", authoritative: options.authoritative ?? true });
  const clock = options.clock ?? new FakeClock();
  return {
    base,
    clock,
    as: (context = {}, extra = {}) =>
      createCommonProducts({
        base,
        clock,
        context: actor({ appId: options.appId ?? "test-app", ...context }),
        currencies: { EUR: 2, TND: 3, USD: 2 },
        ...extra,
      }),
  };
}
