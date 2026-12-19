# Changelog

Format : [Keep a Changelog](https://keepachangelog.com/fr/1.1.0/) — versions : [SemVer](https://semver.org/lang/fr/).

## [0.1.0] — 2026-12-19

Première pré-version interne.

### Ajouté
- Installation depuis GitHub : script `prepare` (compilation à l'installation) ; CommonBase installé depuis `github:Laycos/CommonBase` (plus de copie dans `vendor/`).
- Contrats Zod (produits, variantes, pricebooks, codes-barres, stock, ventes, retours, événements, erreurs), version de contrat 1.
- Persistance via CommonBase : `DataSpaceStore`/`UnitOfWork`, lots atomiques à préconditions de révision, idempotence, outbox et audit dans le même lot.
- Liaisons CommonBase : LOCAL (démo), CLOUD client (démo, un data space), mémoire (tests), `FirestoreAdminStorageAdapter` serveur faisant foi.
- Catalogue, cycle de vie, forfaits, catalogues publiés, import/export CSV.
- Pricebooks exacts multi-devises, devis à empreinte et revalidation.
- Codes-barres : GTIN/GS1/Digital Link, codes internes Code 128, recherche en chaîne (data space → espaces partagés → annuaire commun → externes), brouillon depuis un scan.
- Stock : ledger immuable, coût moyen pondéré, FEFO, réservations, consommation atelier, transferts, inventaires, réconciliation.
- Ventes produit et retours, dossiers de rapprochement.
- Achats (commandes fournisseur, suggestions de réapprovisionnement), analytics.
- Navigateur : douchette HID, caméra, étiquettes SVG, impression système, profil appareil ; hooks React.
- Playground de démonstration et tests (unitaires, intégration, concurrence, E2E Chromium).
