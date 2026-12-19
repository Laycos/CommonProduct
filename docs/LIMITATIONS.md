# Limites connues

## Tests physiques non exécutés

Aucun matériel n'était disponible dans l'environnement de développement :

- **Impression réelle** sur imprimante thermique ou laser et mesure des étiquettes : non faite. Ce qui est testé : les symboles sont décodés par un décodeur indépendant (ZXing) à partir des modules, et les étiquettes SVG sont **rendues dans Chromium**, rastérisées, décodées puis résolues vers le bon SKU (`tests/devices.test.ts`).
- **Douchettes réelles** : non testées. Le comportement clavier est testé par émulation d'événements (`tests/devices.test.ts`) et par saisie clavier Playwright dans le playground (`tests/playground.e2e.test.ts`).
- **Caméras réelles** : non testées. Le cycle de vie (démarrage, anti-répétition, réarmement, arrêt des pistes, contexte non sécurisé) est testé avec un `getUserMedia`/`BarcodeDetector` simulés.
- **Firestore réel / émulateur** : non utilisés (pas de Java/émulateur ni de projet Firebase). `FirestoreAdminStorageAdapter` est testé contre un double en mémoire de l'API Admin (`tests/helpers/fakeAdminFirestore.ts`), y compris une course concurrente sur le dernier exemplaire. **À valider sur l'émulateur Firebase avant production**, avec les index composites (`cp_balances`: `data.variantId` + `data.siteId` ; `cp_price_entries`: `data.variantId` ; `cp_barcodes`: `data.canonical`/`data.alternates` ; `cp_movements`: `data.variantId` + `__name__ desc`).
- **Open Food Facts** : appel testé avec un `fetch` simulé ; aucun appel réseau réel n'a été fait.

## CommonBase

- La portée cloud de CommonBase est **par utilisateur** (`ownerId = uid`, imposée par les règles) : un catalogue/stock partagé par plusieurs utilisateurs d'un locataire n'est pas possible via le SDK Firestore client. Le mode live passe donc par le serveur (`/server`, Admin SDK, owners `ds_{dataSpaceId}`). Une portée « data space partagé » dans CommonBase est recommandée.
- `LocalStorageAdapter` est atomique dans un onglet ; deux onglets écrivant en même temps ne sont pas sérialisés. Acceptable pour la démo, pas pour la production.
- Le package CommonBase n'étant pas publié, les tests utilisent un instantané empaqueté (`vendor/`, CommonBase `d263ff7`).
- Les documents CommonProducts écrits par l'Admin SDK ne sont pas lisibles par les clients CommonBase (owner ≠ uid) : l'application expose ses lectures via ses propres routes serveur.

## Fonctionnel

- Un lot CommonBase est limité à 450 écritures : réceptions/imports très volumineux doivent être découpés (100 lignes par réception).
- Pas de transaction inter-data-spaces (transferts inter-locataires hors V1).
- Une vente préparée (`prepare`) dont le devis diverge doit être annulée et re-préparée.
- Inventaire : un écart est appliqué en delta par rapport au cliché d'ouverture ; si l'article a bougé pendant le comptage, une justification est exigée mais l'arbitrage reste humain.
- Coût : moyenne pondérée par site ; pas de FIFO comptable ni de valorisation multi-devises (pas de conversion implicite).
- Fiscalité : le moteur applique les taux fournis par la `TaxPolicy` de l'application, sans validation fiscale.
- Recherche texte : préfixes de mots (2–12 caractères) ; pas de recherche floue ni de pertinence avancée.
- `EnrichmentPort` (AI Gateway) est défini mais non branché par défaut.
- Annuaire commun : la curation (`directory.publish`) est un service simple ; pas de workflow de modération.
