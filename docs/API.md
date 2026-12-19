# API et politiques

Toutes les commandes prennent `(input, { idempotencyKey?, expectedVersion?, reason? })`. Les entrées sont validées par Zod (`INVALID_ARGUMENT` avec `details.issues`). Les quantités et montants sont des **chaînes décimales** (`"1.235"`), jamais des nombres flottants.

## Fabrique

```ts
createCommonProducts({
  base,                 // CommonBaseBinding (adapter, appId, authoritative, ownerIdFor?)
  context,              // ActorContext vérifié côté serveur
  mode: "live" | "demo",// live exige base.authoritative
  currencies,           // ex. { EUR: 2, TND: 3 } (défauts ISO usuels)
  rounding,             // HALF_UP (défaut) | HALF_EVEN | DOWN | UP
  taxPolicy,            // { version, rateFor({ fiscalCategory, siteId, channel, currency, at }) → "19" (%) }
  directories,          // ProductDirectoryProvider[] (annuaire commun, externes…)
  rolePermissions,      // surcharge de DEFAULT_ROLE_PERMISSIONS
  policies,             // voir ci-dessous
  channels,             // défaut ["POS","WEB","WORKSHOP","WHOLESALE"]
  internalCodePrefix,   // défaut "N4A"
  clock, idGenerator, publisher, enrichment,
}) → { catalog, barcode, pricing, inventory, procurement, sales, analytics, events, directory, kernel, isDemo }
```

## Services

| Service | Méthodes principales |
|---|---|
| `catalog` | `createProduct`, `addVariant`, `updateProduct`, `updateVariant`, `setComposition`, `transition`, `duplicateProduct`, `getProduct`, `getVariant`, `getVariantBySku`, `listProducts`, `search`, `createCategory`, `createCatalog`, `publish`, `unpublish`, `browse`, `exportCsv`, `importCsv` (dry-run par défaut) |
| `barcode` | `classify`, `add`, `retire`, `listForVariant`, `generateInternalCode`, `symbolFor`, `resolve`, `resolveOrThrow`, `createDraftFromScan` |
| `pricing` | `createPricebook`, `updatePricebook`, `listPricebooks`, `addEntry`, `endEntry`, `entriesFor`, `quote`, `getQuote`, `revalidate` |
| `inventory` | `createSite`, `createLocation`, `receive` (dry-run possible), `adjust`, `relocate`, `checkAvailability`, `reserve`, `consume`, `writeOffConsumption`, `release`, `expireReservations`, transferts (`createTransfer`, `dispatchTransfer`, `receiveTransfer`, `closeTransfer`), inventaires (`openCount`, `recordCount`, `submitCount`, `approveCount`, `getCount`), `listMovements`, `listBalances`, `listLots`, `setLotQuality`, `reconcile` |
| `procurement` | `createPurchaseOrder`, `approve`, `cancel`, `close`, `get`, `suggestReplenishment` (ne commande jamais seul) |
| `sales` | `prepare` (réserve), `commit`, `cancel`, `returnItems`, `getSale`, `listSales`, `listReturns`, `openReconciliation`, `resolveReconciliation`, `listReconciliations` |
| `analytics` | `stockSummary`, `valuation` (couverture des coûts), `movementsByCause`, `salesSummary` (par devise, marge estimée sur lignes coûtées), `dormantStock`, `operationalAlerts`, `exportStockCsv` |
| `events` | `pending`, `dispatch`, `subscribe`, `auditTrail` |
| `directory` | `publish`, `withdraw` (curation de l'annuaire commun) |

## Politiques (`policies`)

| Clé | Défaut | Effet |
|---|---|---|
| `allowNegativeStockAdjustments` | `false` | Jamais de stock négatif pour ventes, consommations, réservations, transferts. |
| `defaultQuoteTtlSeconds` | 900 | Au-delà, `revalidate` recalcule ; prix différent → `PRICE_EXPIRED` + nouvelle version du devis. |
| `defaultReservationTtlSeconds` | 1800 | `ttlSeconds: null` = pas d'expiration (ordre de réparation). |
| `directoryTimeoutMs` | 2500 | Délai maximal par annuaire (sinon `timeoutMs` du fournisseur). |
| `lotAllocation` | `FEFO` | Lots périmés ou en quarantaine jamais alloués. |

Règles fixes : un prix sans `effectiveFrom` commence à sa création (le passé n'est jamais réécrit) ; deux entrées actives qui se chevauchent sur le même livre/variante/type/palier → `PRICEBOOK_OVERLAP` ; deux livres éligibles de même priorité qui tarifent le même article → `PRICEBOOK_AMBIGUOUS` ; remise au-delà du plafond de l'entrée → `pricing:discount_override` requis.

## Rôles et permissions par défaut

| Rôle | Permissions |
|---|---|
| `reader` | catalog:read, pricing:read, stock:read |
| `auditor` | + analytics:read, audit:read |
| `catalog_manager` | catalog:*, barcode:write, barcode:create_draft, directory:read_external, pricing:read, stock:read |
| `pricing_manager` | pricing:read/write/discount, analytics:read |
| `stock_manager` | stock:receive/adjust/reserve/consume/transfer/count/reconcile, procurement:write, barcode:create_draft |
| `cashier` | pricing:discount, stock:reserve/consume, sales:commit/cancel/return |
| `manager` | tout, dont stock:count_approve, sales:return_approve, sales:reconcile, pricing:discount_override |
| `system` | events:dispatch, stock:reserve, stock:reconcile (balayage des réservations) |

## Erreurs

`ProductError { code, message, userMessage (FR), details, retryable }`. Codes de la spec : `UNKNOWN_BARCODE`, `AMBIGUOUS_BARCODE`, `PRICE_EXPIRED`, `PRICEBOOK_NOT_ELIGIBLE`, `INSUFFICIENT_STOCK`, `VERSION_CONFLICT`, `RESERVED_EXPIRED`, `RETURN_EXCEEDS_SOLD`, `RECONCILIATION_REQUIRED`. Autres : `INVALID_ARGUMENT`, `INVALID_BARCODE`, `BARCODE_CONFLICT`, `SKU_CONFLICT`, `NOT_FOUND`, `FORBIDDEN`, `CROSS_SCOPE_DENIED`, `INVALID_TRANSITION`, `PRODUCT_NOT_SELLABLE`, `PRODUCT_IN_USE`, `BUNDLE_CYCLE`, `PRICE_NOT_FOUND`, `PRICEBOOK_AMBIGUOUS`, `PRICEBOOK_OVERLAP`, `CURRENCY_NOT_SUPPORTED`, `CURRENCY_MISMATCH`, `PRECISION_EXCEEDED`, `UNIT_CONVERSION_INEXACT`, `DISCOUNT_NOT_AUTHORIZED`, `QUOTE_DIVERGED`, `IDEMPOTENCY_KEY_REUSED`, `RESERVATION_NOT_ACTIVE`, `CONSUMPTION_ALREADY_LINKED`, `SERIAL_CONFLICT`, `LOT_REQUIRED`, `NEGATIVE_STOCK_FORBIDDEN`, `NON_AUTHORITATIVE_STORE`, `SALE_NOT_MODIFIABLE`, `RETURN_NOT_ALLOWED`, `TRANSFER_STATE_INVALID`, `COUNT_STATE_INVALID`, `PO_STATE_INVALID`, `OVER_RECEIPT_NOT_ALLOWED`, `BATCH_TOO_LARGE`, `PROVIDER_UNAVAILABLE`, `STORAGE_ERROR`.

## Flux de vente

| Cas | Appels | Sortie de stock |
|---|---|---|
| Comptoir | `quote` → `sales.commit` | un mouvement `SALE` dans la commande |
| Web / paiement différé | `quote` → `sales.prepare` (réserve) → paiement app → `sales.commit({ saleId })` | à la validation, depuis la réservation |
| Atelier | devis accepté → `inventory.reserve(ttl null)` → pose `inventory.consume` → `sales.commit({ lines: [{ consumptionRef }] })` | un mouvement `CONSUMPTION` à la pose ; aucun à la vente |
| Service / main d'œuvre | `quote` → `commit` | aucune |
| Forfait (`BUNDLE`) | idem comptoir | un mouvement par composant stocké |

`commit` ne crée ni paiement ni facture : `externalRefs` référence ceux de l'application. Avec `paymentAlreadyCaptured: true`, un échec ouvre un dossier de rapprochement (`RECONCILIATION_REQUIRED`).

## Annuaires

```ts
import { CommonDirectoryProvider, openFoodFactsProvider, createHttpDirectoryProvider } from "@n4a/common-products";

directories: [
  new CommonDirectoryProvider(base, "n4a-directory"),   // grant directory:read requis
  openFoodFactsProvider(),                              // permission directory:read_external ; licence ODbL
]
```

Un fournisseur implémente `{ name, kind: "COMMON_DIRECTORY" | "SHARED_DATASPACE" | "EXTERNAL", dataSpaceId?, timeoutMs?, supports(code), lookup(code, { signal, locale }) }` et renvoie des `DirectorySuggestion` (nom, marque, catégories, images, attributs, licence, attribution, confiance). Seul le GTIN est transmis aux fournisseurs externes (User-Agent générique, aucune donnée locataire ou utilisateur).

## Semver

Le contrat public = exports des 6 points d'entrée + schémas Zod + codes d'erreur + types d'événements (`schemaVersion` 1). Ajout optionnel = mineure ; suppression/renommage/changement de sens = majeure. Les documents persistés portent `schemaVersion` CommonBase ; toute migration sera non destructive et réversible.
