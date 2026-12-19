/**
 * Facade: `createCommonProducts(config)` wires every service on one kernel
 * (one actor context, one data space, one CommonBase binding).
 */
import { DirectoryService } from "../adapters/directory/common.js";
import { Kernel, type CommonProductsConfig } from "../infrastructure/kernel.js";
import { AnalyticsService } from "./analytics.js";
import { BarcodeService } from "./barcode.js";
import { CatalogService } from "./catalog.js";
import { EventsService } from "./events.js";
import { InventoryService } from "./inventory.js";
import { PricingService } from "./pricing.js";
import { ProcurementService } from "./procurement.js";
import { SalesService } from "./sales.js";

export interface CommonProducts {
  readonly kernel: Kernel;
  readonly catalog: CatalogService;
  readonly barcode: BarcodeService;
  readonly pricing: PricingService;
  readonly inventory: InventoryService;
  readonly procurement: ProcurementService;
  readonly sales: SalesService;
  readonly analytics: AnalyticsService;
  readonly events: EventsService;
  readonly directory: DirectoryService;
  /** True when running on a non-authoritative store (records flagged isDemo). */
  readonly isDemo: boolean;
}

export function createCommonProducts(config: CommonProductsConfig): CommonProducts {
  const kernel = new Kernel(config);
  const catalog = new CatalogService(kernel);
  const pricing = new PricingService(kernel);
  const inventory = new InventoryService(kernel);
  return {
    kernel,
    catalog,
    barcode: new BarcodeService(kernel, catalog),
    pricing,
    inventory,
    procurement: new ProcurementService(kernel),
    sales: new SalesService(kernel, pricing, inventory),
    analytics: new AnalyticsService(kernel),
    events: new EventsService(kernel),
    directory: new DirectoryService(kernel),
    isDemo: kernel.demo,
  };
}

export { AnalyticsService, BarcodeService, CatalogService, EventsService, InventoryService, PricingService, ProcurementService, SalesService };
export { Ledger } from "./ledger.js";
export { CSV_COLUMNS, type ImportReport, type ImportRowReport, type ProductWithVariants } from "./catalog.js";
export { PRICING_DISCLAIMER, toBaseQuantity } from "./pricing.js";
