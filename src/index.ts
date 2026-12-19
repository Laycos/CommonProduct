/**
 * @n4a/common-products — isomorphic entry point (no browser globals, no
 * secrets, no firebase-admin). Browser devices: "./browser"; server adapters:
 * "./server"; React hooks: "./react"; test helpers: "./testing".
 */
export * from "./contracts/index.js";
export * from "./application/index.js";
export { Kernel, NO_TAX_POLICY, type CommonProductsConfig, type Policies } from "./infrastructure/kernel.js";
export { COLLECTIONS, DataSpaceStore, UnitOfWork, type CollectionName, type Doc } from "./infrastructure/store.js";
export type * from "./ports/index.js";
export * from "./adapters/commonbase/index.js";
export * from "./adapters/directory/index.js";
export { classifyCode, InvalidScanError, type ClassifiedCode, type ScanSource, type Symbology } from "./domain/scan.js";
export { isValidGtin, toGtin14, displayGtin, gs1CheckDigit, isRestrictedCirculation, upcEToUpcA, withCheckDigit } from "./domain/gtin.js";
export { encodeCode128, encodeEan13, encodeEan8, encodeUpcA, symbolToSvg, type EncodedSymbol } from "./domain/symbology.js";
export { parseScaled, formatScaled, parseQty, formatQty, QTY_SCALE, DEFAULT_CURRENCY_PRECISION, CurrencyRegistry, type RoundingMode } from "./domain/decimal.js";
export { csvCell, parseCsv, toCsv } from "./domain/csv.js";
export { LIFECYCLE_TRANSITIONS, assertTransition, isSellable, isReceivable, isReservable } from "./domain/lifecycle.js";
