# @n4a/common-products

SDK N4A **CommonProducts** : cycle de vie produit, catalogue, pricebooks, codes-barres (douchette, caméra, étiquettes), moteur de stock à ledger unique, réservations/consommations atelier, ventes produit et retours — persistés via **CommonBase** (`@n4a/commonbase`).

> Statut : **0.1.0 — pré-version interne**. Testé en logiciel (76 tests, voir [Tests](#tests)). Les tests physiques (imprimantes, douchettes, caméras réelles) **n'ont pas été exécutés** : voir [docs/LIMITATIONS.md](docs/LIMITATIONS.md). Pas de publication commerciale avant validation matérielle et contrôle fiscal par l'application.

## Ce que fait le SDK

| Domaine | Points clés |
|---|---|
| Catalogue (PIM) | Produits/variantes, types `STOCK_ITEM` / `CONSUMABLE` / `SERVICE` / `BUNDLE`, cycle de vie `DRAFT → ACTIVE → SUSPENDED/DISCONTINUED → ARCHIVED`, SKU unique par data space, attributs typés, unités et conversions exactes, catalogues publiés, import/export CSV protégé contre l'injection de formules. |
| Pricebooks | Devises à précision exacte (EUR 2, TND 3…), priorités, canaux, sites, segments, paliers de quantité, fenêtres de dates, remises plafonnées, devis à empreinte et revalidation (`PRICE_EXPIRED`, `QUOTE_DIVERGED`). Le moteur ne valide pas la fiscalité : la `TaxPolicy` est fournie par l'application. |
| Codes-barres | EAN-13/8, UPC-A/E, GTIN-14, GS1-128 (lot, série, péremption), GS1 Digital Link, codes internes Code 128 (jamais de faux EAN). **Recherche en chaîne** : data space courant → espaces partagés (grant) → annuaire commun N4A (grant) → annuaires externes (permission). |
| Stock | Solde par data space + site + emplacement + variante + lot, **journal de mouvements immuable unique**, coût moyen pondéré, FEFO, quarantaine, transferts avec transit, inventaires (aveugles, mouvements concurrents), réservations à expiration, consommation atelier, réconciliation ledger/solde. |
| Ventes & retours | Une seule sortie de stock par unité : vente comptoir en une commande, ou réservation → pose (consommation) → vente **liée sans nouvelle sortie**. Retours plafonnés au vendu, produits montés non remis en stock sans approbation. Paiement déjà capturé + échec → dossier de rapprochement, jamais de re-paiement. Pas de second paiement/facture : le SDK référence ceux de l'application. |
| Matériel | Douchette HID (mode champ ou global), caméra (BarcodeDetector natif, repli ZXing optionnel), étiquettes SVG en mm (50×30, 70×35, A4 3×8) imprimées via la boîte de dialogue du système. |

## Installation

Les deux packages ne sont pas publiés sur npm : ils s'installent **depuis GitHub**, et sont compilés automatiquement à l'installation (script `prepare`).

```bash
npm install zod github:Laycos/CommonBase#v0.1.0 github:Laycos/CommonProduct#v0.1.0
# optionnels : react (hooks), @zxing/library (décodage caméra sans BarcodeDetector)
```

Épinglez toujours une étiquette (`#v0.1.0`) ou un commit, jamais `main`, pour les deux dépôts.

### Installation dans Marketor (ou toute autre app)

1. **Accès aux dépôts.** Si `Laycos/CommonBase` et `Laycos/CommonProduct` sont publics, rien à faire. S'ils restent privés, la machine qui installe (poste, CI, Vercel) doit avoir un accès GitHub en lecture à ces deux dépôts (clé SSH de déploiement ou jeton dans l'URL git).
2. **Installation** : `npm install zod github:Laycos/CommonBase#v0.1.0 github:Laycos/CommonProduct#v0.1.0`.
3. **Côté serveur uniquement** (route API / server action) : créer l'instance avec `createServerCommonProducts` (Firebase Admin), en construisant le contexte acteur depuis la session vérifiée — voir *Serveur* ci-dessous. Ne jamais importer `@n4a/common-products/server` dans un composant client.
4. **Côté navigateur** : seulement `@n4a/common-products/browser` (douchette, caméra, étiquettes) et `/react`. Le navigateur appelle les routes serveur de l'app pour toute écriture réelle.
5. **Index Firestore** : créer les index composites listés dans [docs/LIMITATIONS.md](docs/LIMITATIONS.md) avant la mise en service.
6. **Reprise des données Marketor** : suivre [docs/MARKETOR_MAPPING.md](docs/MARKETOR_MAPPING.md), d'abord dans un espace de démo/staging.

Mise à jour : changer l'étiquette (`#v0.2.0`) puis `npm install` ; lire le [CHANGELOG](CHANGELOG.md) (semver).

## Démarrage rapide

### Serveur (mode live, magasin faisant foi)

```ts
import { getFirestore, FieldPath, FieldValue } from "firebase-admin/firestore";
import { createServerCommonProducts } from "@n4a/common-products/server";

// `actor` est construit côté serveur à partir de la session vérifiée — jamais du corps de la requête.
const cp = createServerCommonProducts({
  firestore: getFirestore(app),
  documentId: FieldPath.documentId(),
  serverTimestamp: () => FieldValue.serverTimestamp(),
  appId: "auto-service",
  context: { appId: "auto-service", tenantId, dataSpaceId, actorId: user.uid, roles: ["cashier"], siteIds: [siteId] },
  taxPolicy: myTaxPolicy,
});

const scan = await cp.barcode.resolve({ code: "4006381333931", purpose: "SALE" });
if (scan.status === "RESOLVED") {
  const quote = await cp.pricing.quote({ currency: "EUR", channel: "POS", siteId, lines: [{ lineId: "l1", variantId: scan.match!.variantId, quantity: "1" }] });
  const sale = await cp.sales.commit(
    { quoteId: quote.quoteId, quoteVersion: quote.quoteVersion, siteId, channel: "POS", lines: [{ quoteLineId: "l1" }], externalRefs: [{ type: "Invoice", id: invoiceId }] },
    { idempotencyKey: `sale-${ticketId}` },
  );
}
```

### Navigateur (démo locale, ventes réelles bloquées)

```ts
import { createCommonBase } from "@n4a/commonbase";
import { createCommonProducts } from "@n4a/common-products";
import { bindCommonBaseLocal, HidScanner } from "@n4a/common-products/browser";

const client = createCommonBase({ appId: "auto-service" });
await client.init();
const cp = createCommonProducts({ base: bindCommonBaseLocal(client), mode: "demo", context: { /* … */ } });
new HidScanner({ onScan: (e) => cp.barcode.resolve(e.raw) }).attachToField(document.querySelector("#scan")!);
```

Un magasin navigateur (LocalStorage ou SDK Firestore client) n'est **jamais** faisant foi : `mode: "live"` lève `NON_AUTHORITATIVE_STORE`, et en démo toute vente liée à un paiement ou une facture est refusée.

## Points d'entrée

| Import | Contenu | Environnement |
|---|---|---|
| `@n4a/common-products` | contrats, services, liaisons CommonBase, annuaires, domaine | isomorphe |
| `@n4a/common-products/contracts` | schémas Zod, types, codes d'erreur | isomorphe |
| `@n4a/common-products/server` | `FirestoreAdminStorageAdapter`, `createServerCommonProducts` | serveur uniquement |
| `@n4a/common-products/browser` | douchette, caméra, étiquettes, impression, profil appareil | navigateur |
| `@n4a/common-products/react` | `useBarcodeScanner`, `useScanField`, `useCameraScanner`, `useScanResolver`, `LabelPreview` | navigateur |
| `@n4a/common-products/testing` | magasin CommonBase en mémoire (vrai `LocalStorageAdapter`), horloge, fixtures | tests |

## Playground

```bash
npm install
npm run playground      # http://localhost:5180 — démo CommonBase LOCAL
```

Douchette (tapez un code + Entrée), caméra (localhost/HTTPS), panier, vente démo, réception, code inconnu → suggestion de l'annuaire commun → brouillon, aperçu et impression d'étiquettes.

## Tests

```bash
npm test          # vitest : unitaires, intégration, concurrence, E2E Chromium (si Playwright est présent)
npm run typecheck
npm run build
```

La matrice de la spec §10 est couverte test par test : voir [docs/TESTING.md](docs/TESTING.md).

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — modules, ports, flux de recherche code-barres
- [docs/ADR-001-ownership-atomicity.md](docs/ADR-001-ownership-atomicity.md) — propriété des données et atomicité
- [docs/API.md](docs/API.md) — API, politiques, permissions, erreurs, événements
- [docs/MARKETOR_MAPPING.md](docs/MARKETOR_MAPPING.md) — correspondance avec Marketor
- [docs/HARDWARE_GUIDE.md](docs/HARDWARE_GUIDE.md) — douchettes, caméras, imprimantes d'étiquettes
- [docs/LIMITATIONS.md](docs/LIMITATIONS.md) — limites connues et tests physiques non exécutés
- [docs/TESTING.md](docs/TESTING.md) — couverture de la matrice de tests
- [CHANGELOG.md](CHANGELOG.md) — versions (semver)
