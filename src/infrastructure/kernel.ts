/**
 * Shared runtime of all services: configuration, authorization, clock, ids,
 * idempotency, outbox events and audit trail — all written inside the same
 * atomic CommonBase batch as the business change.
 */
import { ActorContextSchema, DEFAULT_ROLE_PERMISSIONS, type ActorContext, type ActorContextInput, type Grant, type Permission, type Role } from "../contracts/context.js";
import { ProductError } from "../contracts/errors.js";
import type { AuditRecord, DomainEvent, EventType, OutboxRecord } from "../contracts/events.js";
import { CurrencyRegistry, type RoundingMode } from "../domain/decimal.js";
import { fingerprint } from "@n4a/commonbase";
import { keyId } from "../domain/hash.js";
import { createIdGenerator, type IdGenerator } from "../domain/ids.js";
import type { CommonBaseBinding, Clock, EnrichmentPort, EventPublisher, ProductDirectoryProvider, TaxPolicy } from "../ports/index.js";
import { COLLECTIONS, DataSpaceStore, type UnitOfWork } from "./store.js";

export interface CommonProductsConfig {
  /** CommonBase persistence binding (see adapters/commonbase). */
  base: CommonBaseBinding;
  /** Authenticated actor (built server-side). */
  context: ActorContextInput;
  /**
   * "live": requires an authoritative store. "demo": any store; every record is
   * flagged isDemo and must never be used as real sales/stock.
   */
  mode?: "live" | "demo";
  clock?: Clock;
  idGenerator?: IdGenerator;
  currencies?: Record<string, number>;
  rounding?: RoundingMode;
  taxPolicy?: TaxPolicy;
  /** Directory chain consulted for unknown codes (common directory, shared spaces, external). */
  directories?: ProductDirectoryProvider[];
  enrichment?: EnrichmentPort;
  publisher?: EventPublisher;
  rolePermissions?: Partial<Record<Role, readonly Permission[]>>;
  /** Barcode prefixes identifying internally generated codes. */
  internalCodePrefixes?: string[];
  /** Prefix for generated internal codes (Code 128). */
  internalCodePrefix?: string;
  policies?: Partial<Policies>;
  /** Channels accepted by this installation. */
  channels?: string[];
}

export interface Policies {
  /** Negative stock is refused by default; never allowed for sales, reservations and transfers. */
  allowNegativeStockAdjustments: boolean;
  defaultQuoteTtlSeconds: number;
  defaultReservationTtlSeconds: number;
  /** Max directory lookup time per provider. */
  directoryTimeoutMs: number;
  /** Lot allocation: FEFO when expiry dates are known, else FIFO by lot creation. */
  lotAllocation: "FEFO" | "FIFO";
}

const DEFAULT_POLICIES: Policies = {
  allowNegativeStockAdjustments: false,
  defaultQuoteTtlSeconds: 900,
  defaultReservationTtlSeconds: 1800,
  directoryTimeoutMs: 2500,
  lotAllocation: "FEFO",
};

/** Default tax policy: 0% everywhere — apps MUST inject their own configuration. */
export const NO_TAX_POLICY: TaxPolicy = { version: "none", rateFor: () => "0" };

export class Kernel {
  readonly ctx: ActorContext;
  readonly store: DataSpaceStore;
  readonly clock: Clock;
  readonly newId: IdGenerator;
  readonly currencies: CurrencyRegistry;
  readonly rounding: RoundingMode;
  readonly taxPolicy: TaxPolicy;
  readonly directories: ProductDirectoryProvider[];
  readonly enrichment?: EnrichmentPort;
  readonly publisher?: EventPublisher;
  readonly policies: Policies;
  readonly demo: boolean;
  readonly internalCodePrefixes: string[];
  readonly internalCodePrefix: string;
  readonly channels: string[];
  private readonly permissions: Set<Permission>;
  private readonly listeners = new Set<(e: DomainEvent) => void>();

  constructor(readonly config: CommonProductsConfig) {
    const parsed = ActorContextSchema.safeParse(config.context);
    if (!parsed.success) throw new ProductError("INVALID_ARGUMENT", { message: "Invalid actor context", details: { issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) } });
    this.ctx = parsed.data;
    if (this.ctx.appId !== config.base.appId) {
      throw new ProductError("CROSS_SCOPE_DENIED", { message: `Actor app "${this.ctx.appId}" cannot use the CommonBase namespace of app "${config.base.appId}"` });
    }
    this.demo = (config.mode ?? "live") === "demo";
    if (!this.demo && !config.base.authoritative) {
      throw new ProductError("NON_AUTHORITATIVE_STORE", {
        message: `Store "${config.base.label ?? "unnamed"}" is not authoritative (browser/local). Use mode: "demo" or a trusted server-side CommonBase adapter.`,
      });
    }
    this.clock = config.clock ?? { now: () => new Date() };
    this.newId = config.idGenerator ?? createIdGenerator(() => this.clock.now().getTime());
    this.store = new DataSpaceStore(config.base, this.ctx.dataSpaceId, () => this.clock.now());
    this.currencies = new CurrencyRegistry(config.currencies);
    this.rounding = config.rounding ?? "HALF_UP";
    this.taxPolicy = config.taxPolicy ?? NO_TAX_POLICY;
    this.directories = config.directories ?? [];
    if (config.enrichment) this.enrichment = config.enrichment;
    if (config.publisher) this.publisher = config.publisher;
    this.policies = { ...DEFAULT_POLICIES, ...(config.policies ?? {}) };
    this.internalCodePrefixes = [...(config.internalCodePrefixes ?? []), config.internalCodePrefix ?? "N4A"];
    this.internalCodePrefix = config.internalCodePrefix ?? "N4A";
    this.channels = config.channels ?? ["POS", "WEB", "WORKSHOP", "WHOLESALE"];
    const roleMap = { ...DEFAULT_ROLE_PERMISSIONS, ...(config.rolePermissions ?? {}) };
    this.permissions = new Set(this.ctx.roles.flatMap((r) => roleMap[r] ?? []));
  }

  get actorId(): string {
    return this.ctx.actorId;
  }

  can(p: Permission): boolean {
    return this.permissions.has(p);
  }

  /** Throws FORBIDDEN unless the actor holds `p` (and may act on `siteId`). */
  authorize(p: Permission, scope: { siteId?: string | undefined } = {}): void {
    if (!this.permissions.has(p)) throw new ProductError("FORBIDDEN", { message: `Missing permission ${p}`, details: { permission: p } });
    if (scope.siteId) this.authorizeSite(scope.siteId);
  }

  authorizeSite(siteId: string): void {
    if (this.ctx.siteIds !== "*" && !this.ctx.siteIds.includes(siteId)) {
      throw new ProductError("FORBIDDEN", { message: `Site ${siteId} is outside the actor's scope`, details: { siteId } });
    }
  }

  assertChannel(channel: string): void {
    if (!this.channels.includes(channel)) throw new ProductError("INVALID_ARGUMENT", { message: `Unknown channel ${channel}`, details: { channel } });
  }

  /** Explicit cross-data-space grant check (default deny). */
  grantFor(dataSpaceId: string, scope: Grant["scopes"][number]): Grant | null {
    if (dataSpaceId === this.ctx.dataSpaceId) return null;
    const now = this.clock.now().getTime();
    const g = this.ctx.grants.find((x) => x.dataSpaceId === dataSpaceId && x.scopes.includes(scope) && (!x.expiresAt || Date.parse(x.expiresAt) > now));
    if (!g) throw new ProductError("CROSS_SCOPE_DENIED", { details: { dataSpaceId, scope } });
    return g;
  }

  /** Store of another data space, only through an explicit grant. */
  foreignStore(dataSpaceId: string, scope: Grant["scopes"][number]): DataSpaceStore {
    this.grantFor(dataSpaceId, scope);
    return new DataSpaceStore(this.config.base, dataSpaceId, () => this.clock.now());
  }

  nowIso(): string {
    return this.clock.now().toISOString();
  }

  // ---------------------------------------------------------------- idempotency

  /**
   * Executes a command once per idempotency key. A replay with the same
   * payload returns the original result; a different payload under the same
   * key is rejected (IDEMPOTENCY_KEY_REUSED).
   */
  async command<R>(
    name: string,
    idempotencyKey: string | undefined,
    request: unknown,
    run: (tx: UnitOfWork) => Promise<R>,
    opts: { retries?: number } = {},
  ): Promise<R> {
    const requestHash = fingerprint(request);
    const idemId = idempotencyKey ? keyId("idem", this.ctx.dataSpaceId, name, idempotencyKey) : null;
    return this.store.transact(
      async (tx) => {
        if (idemId) {
          const prior = await tx.get<{ command: string; requestHash: string; result: R }>(COLLECTIONS.idempotency, idemId);
          if (prior) {
            if (prior.requestHash !== requestHash || prior.command !== name) {
              throw new ProductError("IDEMPOTENCY_KEY_REUSED", { details: { command: name } });
            }
            return prior.result;
          }
        }
        const result = await run(tx);
        if (idemId) {
          tx.create(COLLECTIONS.idempotency, idemId, { command: name, requestHash, result: result as unknown as Record<string, unknown>, actorId: this.actorId, at: tx.now });
        }
        return result;
      },
      { label: name, ...opts },
    );
  }

  // ---------------------------------------------------------------- events & audit

  emit(
    tx: UnitOfWork,
    e: { type: EventType; aggregateType: string; aggregateId: string; aggregateVersion: number; siteId?: string; locationId?: string; payload: Record<string, unknown>; correlationId?: string },
  ): DomainEvent {
    const eventId = this.newId("evt");
    const event: DomainEvent = {
      eventId,
      type: e.type,
      schemaVersion: 1,
      dataSpaceId: this.ctx.dataSpaceId,
      aggregateType: e.aggregateType,
      aggregateId: e.aggregateId,
      aggregateVersion: e.aggregateVersion,
      ...(e.siteId ? { siteId: e.siteId } : {}),
      ...(e.locationId ? { locationId: e.locationId } : {}),
      occurredAt: tx.now,
      correlationId: e.correlationId ?? this.ctx.traceId ?? eventId,
      ...(this.ctx.traceId ? { traceId: this.ctx.traceId } : {}),
      actorId: this.actorId,
      payload: e.payload,
    };
    const rec: Omit<OutboxRecord, "id" | "version" | "createdAt" | "updatedAt"> = { ...event, dispatched: false, attempts: 0 };
    tx.create(COLLECTIONS.outbox, eventId, rec);
    tx.onCommit(() => this.listeners.forEach((l) => l(event)));
    return event;
  }

  audit(tx: UnitOfWork, a: { action: string; target: { type: string; id: string }; before?: Record<string, unknown>; after?: Record<string, unknown>; reason?: string; correlationId?: string }): void {
    const id = this.newId("aud");
    const rec: Omit<AuditRecord, "id" | "version" | "createdAt" | "updatedAt"> = {
      dataSpaceId: this.ctx.dataSpaceId,
      action: a.action,
      actorId: this.actorId,
      target: a.target,
      at: tx.now,
      correlationId: a.correlationId ?? this.ctx.traceId ?? id,
      ...(a.before ? { before: redact(a.before) } : {}),
      ...(a.after ? { after: redact(a.after) } : {}),
      ...(a.reason ? { reason: a.reason } : {}),
    };
    tx.create(COLLECTIONS.audit, id, rec);
  }

  onEvent(listener: (e: DomainEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

const SENSITIVE = /(token|secret|password|apikey|api_key|authorization|iban|card)/i;
function redact(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined) continue;
    out[k] = SENSITIVE.test(k) ? "[redacted]" : v && typeof v === "object" && !Array.isArray(v) ? redact(v as Record<string, unknown>) : v;
  }
  return out;
}
