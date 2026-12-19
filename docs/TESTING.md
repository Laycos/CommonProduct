# Couverture de la matrice de tests (spec §10)

| Test de la spec | Fichier / cas |
|---|---|
| Ajout par EAN valide / zéro initial / conflit | `barcode.test.ts` — *valid EAN…*, *leading zero…*, *invalid check digit… conflicts* |
| Code inconnu en réception et caisse | `barcode.test.ts` — *at reception: controlled draft*, *at the till a cashier cannot create* |
| Deux scans réels d'un SKU | `devices.test.ts` — *two real scans… two events*, *one unit per scan* ; `playground.e2e.test.ts` |
| Caméra fermée et scan répété | `devices.test.ts` — *does not repeat a code held in view, re-arms…, releases the camera on stop* |
| Génération étiquette + rescanner | `devices.test.ts` — *label → rendered in a real browser engine → decoded → resolves* (test physique : [HARDWARE_GUIDE](HARDWARE_GUIDE.md)) |
| Pricebook dates/priorités/quantité/devis expiré | `pricing.test.ts` — *dates*, *priorities*, *quantity tiers*, *expired quote is revalidated* |
| Prix TND 3 décimales et EUR 2 | `pricing.test.ts` — *TND with 3 decimals*, *EUR with 2 decimals* ; `domain.test.ts` |
| Service sans stock / forfait composants | `inventory.test.ts` — *a service never moves stock*, *a bundle sale moves each component exactly once* |
| Réception idempotente et partielle | `inventory.test.ts` — *is idempotent*, *partial receipts against a purchase order* |
| Deux ventes du dernier exemplaire simultanées | `inventory.test.ts` — *exactly one succeeds* ; `server-adapter.test.ts` (adaptateur serveur) |
| Réservation → pose → ProductSale | `inventory.test.ts` — *exactly one exit movement and links the sale* |
| Retour excessif / produit monté | `sales.test.ts` — *cannot return more than sold*, *a mounted part is not restocked* |
| Transfert et inventaire concurrent | `inventory.test.ts` — *transfer with a loss*, *count with movements during counting* |
| Crash après effet externe / retry | `sales.test.ts` — *payment captured then commit fails*, *stock gone after payment* |
| Cross-tenant/app sans grant | `security.test.ts` — *cross-tenant without grant*, *cross-app*, *each data space isolated* ; `barcode.test.ts` (grants d'annuaire) |
| App offline/local demo | `security.test.ts` — *live mode refuses a non-authoritative store*, *demo mode… blocks real sales* |
| Migrations/import/export | `security.test.ts` — *CSV formulas*, *import dry-run… round-trip* |

Autres : chaîne de recherche (`barcode.test.ts` *lookup chain*), adaptateur Admin (`server-adapter.test.ts`), parcours complet de la *Definition of Done* (`definition-of-done.test.ts`).

Les tests utilisent le **vrai** `LocalStorageAdapter` de CommonBase (sur un stockage en mémoire), pas un mock. Les tests Chromium (`devices`, `playground.e2e`) sont ignorés si Playwright n'est pas installé.
