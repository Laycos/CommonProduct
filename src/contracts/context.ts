import { z } from "zod";
import { IdSchema } from "./common.js";

export const ROLES = ["catalog_manager", "pricing_manager", "stock_manager", "cashier", "manager", "auditor", "reader", "system"] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  "catalog:read",
  "catalog:write",
  "catalog:publish",
  "catalog:import",
  "barcode:write",
  "barcode:create_draft",
  "directory:read_external",
  "pricing:read",
  "pricing:write",
  "pricing:discount",
  "pricing:discount_override",
  "stock:read",
  "stock:receive",
  "stock:adjust",
  "stock:reserve",
  "stock:consume",
  "stock:transfer",
  "stock:count",
  "stock:count_approve",
  "stock:reconcile",
  "procurement:write",
  "procurement:approve",
  "sales:commit",
  "sales:cancel",
  "sales:return",
  "sales:return_approve",
  "sales:reconcile",
  "analytics:read",
  "audit:read",
  "events:dispatch",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/**
 * Explicit cross-dataSpace grant (spec §3): CommonProducts never shares data
 * across tenants/apps unless the application resolved such a grant through
 * CommonBase/its own entitlement system. Default: none.
 */
export const GrantSchema = z.object({
  /** Data space whose data may be read/used. */
  dataSpaceId: IdSchema,
  scopes: z.array(z.enum(["directory:read", "catalog:read", "stock:read", "stock:reserve"])).min(1),
  siteIds: z.array(IdSchema).optional(),
  channels: z.array(z.string()).optional(),
  expiresAt: z.string().datetime({ offset: true }).optional(),
});
export type Grant = z.infer<typeof GrantSchema>;

/**
 * Authenticated actor context — built SERVER-SIDE from the verified session.
 * Never trust a tenant/dataSpace id coming from the browser.
 */
export const ActorContextSchema = z.object({
  appId: z.string().regex(/^[a-z][a-z0-9-]{1,47}$/),
  tenantId: IdSchema,
  dataSpaceId: IdSchema,
  actorId: z.string().min(1).max(128),
  roles: z.array(z.enum(ROLES)).min(1),
  /** Sites the actor may operate. "*" = all sites of the data space. */
  siteIds: z.union([z.literal("*"), z.array(IdSchema)]).default("*"),
  grants: z.array(GrantSchema).default([]),
  traceId: z.string().max(128).optional(),
  locale: z.string().optional(),
});
export type ActorContextInput = z.input<typeof ActorContextSchema>;
export type ActorContext = z.infer<typeof ActorContextSchema>;

export const DEFAULT_ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  reader: ["catalog:read", "pricing:read", "stock:read"],
  auditor: ["catalog:read", "pricing:read", "stock:read", "analytics:read", "audit:read"],
  catalog_manager: ["catalog:read", "catalog:write", "catalog:publish", "catalog:import", "barcode:write", "barcode:create_draft", "directory:read_external", "pricing:read", "stock:read"],
  pricing_manager: ["catalog:read", "pricing:read", "pricing:write", "pricing:discount", "stock:read", "analytics:read"],
  stock_manager: [
    "catalog:read", "barcode:create_draft", "directory:read_external", "pricing:read", "stock:read", "stock:receive", "stock:adjust", "stock:reserve",
    "stock:consume", "stock:transfer", "stock:count", "stock:reconcile", "procurement:write", "analytics:read",
  ],
  cashier: ["catalog:read", "pricing:read", "pricing:discount", "stock:read", "stock:reserve", "stock:consume", "sales:commit", "sales:cancel", "sales:return"],
  manager: [
    "catalog:read", "catalog:write", "catalog:publish", "catalog:import", "barcode:write", "barcode:create_draft", "directory:read_external",
    "pricing:read", "pricing:write", "pricing:discount", "pricing:discount_override", "stock:read", "stock:receive", "stock:adjust",
    "stock:reserve", "stock:consume", "stock:transfer", "stock:count", "stock:count_approve", "stock:reconcile", "procurement:write",
    "procurement:approve", "sales:commit", "sales:cancel", "sales:return", "sales:return_approve", "sales:reconcile", "analytics:read",
    "audit:read", "events:dispatch",
  ],
  system: ["events:dispatch", "stock:reserve", "stock:reconcile", "catalog:read", "stock:read"],
};
