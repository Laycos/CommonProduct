# Correspondance Marketor → CommonProducts

Audit en lecture seule de Marketor (`src/db/schema.ts`, commit `c3ad33d`). **Rien n'a été modifié dans Marketor ni en production.** Aucun code n'a été copié : seules des idées ont été reprises et réimplémentées (réservation conditionnelle, protection des cellules CSV, unicité des mouvements par référence).

## Tables

| Marketor | CommonProducts | Notes de migration |
|---|---|---|
| `products` (`sku`, `name`, `description`, `category_id`, `price_cents`, `currency`, `status`, `is_demo_data`) | `Product` + variante par défaut (`Variant.sku`) + entrée de pricebook standard | `price_cents` (entier) → `price` décimal exact selon la devise ; `description` → `descriptions.fr` ; `is_demo_data` → import en data space de démo. |
| `status` `draft/active/inactive/archived` | `DRAFT/ACTIVE/SUSPENDED/ARCHIVED` | `inactive` → `SUSPENDED` (vente bloquée, réception possible). |
| `product_variants` (`sku`, `label`, `price_cents` nullable, `active`) | `Variant` (`sku`, `name`, `active`) + entrée de prix si `price_cents` non nul | prix nul ⇒ prix produit. |
| `categories` (`slug`, `name`) | `Category` | slug conservé en `sourceRef`/tag si besoin. |
| `product_images` (`url`, `blob_path`, `position`) | `Product.images[]` (`url`, `fileId`) | ordre conservé. |
| `inventory` (une ligne par unité : `on_hand`, `reserved`, `low_stock_threshold`, `initial_stock`) | `InventoryBalance` (site + emplacement + variante + lot) + mouvement `OPENING`/`IMPORT` | Marketor n'a ni sites, ni emplacements, ni lots : import dans un site/emplacement « principal ». `low_stock_threshold` → `Variant.reorderPoint`. |
| `stock_reservations` (`order_id`, `status active/committed/released`, `expires_at`) | `Reservation` (`ownerRef {type:"Order"}`, `ACTIVE/CONSUMED/RELEASED/EXPIRED`) | réservations actives importées seulement si la commande est encore ouverte. |
| `stock_movements` (`delta`, `kind initial/sale/adjustment/import/return`, `ref_id`, unicité tenant+kind+ref+produit+variante) | `StockMovement` (`reason OPENING/SALE/ADJUSTMENT/IMPORT/RETURN_RESTOCK`, `originRef`) | l'unicité Marketor devient l'idempotence de commande + `originRef`. |
| `order_items` (`unit_price_cents`, `quantity`, `sku`, `name`) | `ProductSaleLine` (instantané prix/taxe/coût) | taxes Marketor en points de base TTC → `taxMode: INCLUSIVE` + `TaxPolicy`. |
| `stock_alerts` | `analytics.stockSummary` (`lowStock`) / `operationalAlerts` | calculé, non stocké. |
| `payments`, `refunds`, `orders` | **restent dans l'application** | référencés par `externalRefs` / `orderRef`. |

## Absent de Marketor (nouveau)

Codes-barres et recherche en chaîne, pricebooks (dates, priorités, paliers, canaux), multi-sites/emplacements/lots/séries, coût moyen pondéré, achats, transferts, inventaires, consommation atelier, retours avec disposition, outbox/audit.

## Procédure d'import proposée (non exécutée)

1. Export Marketor en CSV par l'outil d'export existant (cellules déjà protégées).
2. `catalog.importCsv(csv, { dryRun: true })` dans un **data space de démo/staging** ; revue du rapport ligne à ligne.
3. Import réel avec clés d'idempotence déterministes (`csv-new-{sku}`) : rejouable sans doublon.
4. Stocks : `inventory.receive`/`adjust` avec `reason: OPENING`, référence `marketor:{inventory.id}`.
5. Conservation des identifiants historiques via `sourceRef`/`originRef` si autorisé.
6. Pas de double écriture Marketor ↔ CommonProducts, pas de migration de production sans accord explicite.
