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
- CommonBase n'étant pas publié sur npm, il est installé depuis GitHub, épinglé sur l'étiquette `Laycos/CommonBase#v0.1.0` (commit `25eaf08`) ; la dépendance pair déclarée est `>=0.1.0 <0.2.0`.
- **Ce que CommonProducts réutilise de CommonBase** : le port `StorageAdapter` (lectures, `writeBatch` atomique à préconditions de révision), `LocalStorageAdapter`, `NamespaceManager` (chemins Firestore et validation), `serializeData`/`deserializeData`, `fingerprint`, `CommonBaseError`/`isCommonBaseError`, `createCommonBase`/`CommonBaseClient` (liaisons navigateur).
- **Ce qui reste réimplémenté faute d'export public dans CommonBase 0.1.0** (à remplacer dès que CommonBase les expose) :
  - l'assemblage des enveloppes (révision, horodatages) dans `UnitOfWork` : les repositories CommonBase écrivent une collection à la fois et n'offrent pas de lot multi-collections ;
  - l'encodage/décodage des curseurs de pagination et le tri (`encodeCursor`, `decodeCursor`, `normalizeSort` sont internes) dans `FirestoreAdminStorageAdapter`, au même format `{v,id,f}` ;
  - le motif d'identifiant de profil local (`PROFILE_ID_PATTERN` interne) dans `localOwnerId` ;
  - un adaptateur Firestore **Admin** : CommonBase ne fournit qu'un adaptateur client.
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
