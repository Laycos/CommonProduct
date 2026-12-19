# Architecture

## Vue d'ensemble

```
             application (Auto Service, POS, e-commerce…)
                 │  contexte acteur vérifié côté serveur
                 ▼
 ┌──────────────── @n4a/common-products ─────────────────┐
 │ contracts (Zod)   domain (pur, sans I/O)              │
 │   produits, prix, codes, stock, ventes, erreurs      │
 │                                                       │
 │ application (services)                                │
 │   catalog · barcode · pricing · inventory (ledger)    │
 │   procurement · sales · analytics · events · directory│
 │                                                       │
 │ infrastructure: Kernel (authz, idempotence, outbox,   │
 │   audit) · DataSpaceStore + UnitOfWork                │
 │                                                       │
 │ ports: CommonBaseBinding, ProductDirectoryProvider,   │
 │   TaxPolicy, EventPublisher, EnrichmentPort, Clock    │
 └───────┬───────────────────────────────┬───────────────┘
         │ StorageAdapter (CommonBase)   │ adapters
         ▼                               ▼
  CommonBase: LocalStorageAdapter   directory: annuaire commun, HTTP (Open Food Facts)
              FirestoreAdapter      server: FirestoreAdminStorageAdapter
                                    browser: douchette, caméra, étiquettes, impression
```

Le cœur ne connaît que des **ports**. Il ne dépend ni de Firebase, ni du DOM, ni de React : `src/index.ts` est isomorphe ; le serveur (`/server`) et le navigateur (`/browser`, `/react`) sont des points d'entrée séparés.

## Persistance via CommonBase

- Chaque objet métier est une enveloppe CommonBase (`id, appId, ownerId, collection, schemaVersion, revision, createdAt, updatedAt, data`). Les collections sont préfixées `cp_` (`cp_products`, `cp_variants`, `cp_barcodes`, `cp_balances`, `cp_movements`, `cp_reservations`, `cp_sales`, `cp_idempotency`, `cp_outbox`, `cp_audit`, …).
- Un **data space** (catalogue + stock d'un locataire, ou annuaire commun) correspond à un *owner* CommonBase : `ds_{dataSpaceId}` côté serveur, `{profil}_{dataSpace}` en local, l'uid en cloud client (un seul data space possible, règles CommonBase).
- Toute commande passe par une **UnitOfWork** : lectures suivies (révision), écritures accumulées, puis **un seul `writeBatch` CommonBase** avec préconditions de révision (`expectedRevision`). CommonBase applique le lot tout-ou-rien ; en cas de conflit (`REVISION_CONFLICT`/`ALREADY_EXISTS`) la commande est rejouée depuis des lectures fraîches (6 essais, backoff) puis échoue en `VERSION_CONFLICT`.
- Dans le **même lot** : changement métier, enregistrement d'idempotence, événements outbox, audit. Il n'existe donc pas d'état où le stock a bougé sans événement ni journal.
- Unicité (SKU, code-barres canonique, code de site/emplacement, pricebook standard par devise) : documents déterministes `cp_unique_keys` (`keyId = sha256`) créés avec `expectedRevision: null` dans le lot.

Voir [ADR-001](ADR-001-ownership-atomicity.md).

## Ledger de stock

- `cp_balances` : solde par site + emplacement + variante + lot (`onHand`, `reserved`, `sellable`, version).
- `cp_movements` : mouvements **immuables**, signés, avec cause (`originRef`), coût unitaire figé, `onHandAfter` et `balanceVersionAfter`. C'est la source de vérité ; `inventory.reconcile` vérifie solde = somme des mouvements.
- Seuls `Ledger.move` et `Ledger.reserveOn` modifient un solde. Stock négatif refusé (ventes, consommations, transferts), réservé protégé.
- Une unité vendue sort **une seule fois** : vente comptoir (`SALE`), ou consommation atelier (`CONSUMPTION`) liée ensuite à la vente sans mouvement (`stockCause: CONSUMPTION`). Les services et composants non stockés ne bougent jamais le stock ; un forfait (`BUNDLE`) sort chacun de ses composants stockés une fois.
- Quantités en entiers à 6 décimales (`QTY_SCALE`), montants en entiers à la précision de la devise ; aucun flottant.

## Recherche d'un code scanné

`barcode.resolve({ code, purpose })` :

1. **Normalisation** : préfixe AIM, caractères de contrôle, GS (FNC1), GTIN-8/12/13/14 → GTIN-14 canonique, GS1 (01/10/21/17), Digital Link (jamais suivi), codes internes. Code illisible → `INVALID`.
2. **Data space courant** : index des codes (canonique + formes alternatives), SKU (clé unique), codes fournisseurs (`supplierAliases`). Le rôle préféré (`preferRole`) et le data space propre départagent les ambiguïtés.
3. **Data spaces partagés** : uniquement ceux pour lesquels le contexte porte un grant `catalog:read` non expiré. Résultats marqués `sellable: false` (on ne vend pas le produit d'un autre).
4. **Annuaires** (`ProductDirectoryProvider`), si rien n'est trouvé :
   - annuaire commun N4A (`CommonDirectoryProvider`, un data space dédié) — exige un grant `directory:read` ;
   - autres data spaces publiés (`SHARED_DATASPACE`) — même règle ;
   - fournisseurs externes (`EXTERNAL`, ex. Open Food Facts) — exigent la permission `directory:read_external`, jamais pour les numéros à circulation restreinte (préfixes 02, 04, 2x…), délai maximal par fournisseur, cache 10 min par data space.
   Les suggestions sont **non contractuelles** (`authoritative: false`), portent provenance et licence et ne contiennent jamais prix, coût, taxe ni stock.
5. **Inconnu** → `UNKNOWN` + `allowedActions` (`CREATE_DRAFT` seulement si l'acteur peut créer ; à la caisse il faut `catalog:write`). Rien n'est créé ni vendu automatiquement ; `createDraftFromScan` crée un produit `DRAFT` sans prix ni stock, avec le code, dans une seule transaction.

`searched[]` trace chaque source consultée (HIT/MISS/SKIPPED/ERROR, durée) pour l'UX et le support.

## Sécurité

- Le contexte acteur (`appId, tenantId, dataSpaceId, actorId, roles, siteIds, grants`) est **construit côté serveur**. `appId` doit égaler celui de la liaison CommonBase (`CROSS_SCOPE_DENIED`).
- Chaque service vérifie permission, site, état de l'objet et montants (remises plafonnées, prix recalculés depuis le devis serveur).
- Accès inter-data-space uniquement par grant explicite et non expiré (`catalog:read`, `directory:read`, …).
- Audit avec masquage des clés sensibles (`token`, `secret`, `password`, `iban`, `card`…). Aucun secret dans le package client.

## Événements

Outbox transactionnelle (`cp_outbox`) : `events.dispatch(handler)` publie dans l'ordre et marque envoyé ; les consommateurs dédupliquent sur `eventId` et ignorent les `aggregateVersion` anciennes. Types : `ProductCreated`, `ProductUpdated`, `ProductStateChanged`, `ProductPublished`, `BarcodeAdded`, `BarcodeRetired`, `PriceChanged`, `InventoryReceived`, `StockChanged`, `ReservationChanged`, `TransferChanged`, `InventoryCountApproved`, `ProductSaleCommitted`, `ProductSaleCancelled`, `ProductReturned`, `ReconciliationCaseOpened`.
