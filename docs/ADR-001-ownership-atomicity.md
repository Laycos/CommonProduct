# ADR-001 — Propriété des données et atomicité

- Statut : accepté (v0.1.0)
- Contexte : spec CommonProducts §2–§7 ; CommonBase @ `d263ff7`

## Contexte

CommonProducts doit garantir : un ledger de stock unique et exact, des commandes idempotentes, une seule sortie de stock par unité vendue, aucun double paiement/facture, et l'isolation entre locataires et applications. La persistance est imposée : **CommonBase**. CommonBase fournit un port `StorageAdapter` avec `writeBatch` atomique et préconditions de révision, des adaptateurs LocalStorage (navigateur) et Firestore client (par utilisateur, règles de sécurité), mais pas de transaction interactive, pas de portée « locataire partagé », pas d'outbox ni d'audit.

## Décisions

1. **Propriété.** CommonProducts est propriétaire des produits, variantes, codes, pricebooks, soldes, mouvements, réservations, consommations, ventes produit et retours. L'application reste propriétaire des clients, ordres de réparation, paiements, factures et de la fiscalité ; CommonProducts ne stocke que des **références** opaques (`orderRef`, `externalRefs`) et ne crée jamais de paiement ni de facture.
2. **Unité de cohérence = un data space.** Toutes les écritures d'une commande portent sur un seul data space (un owner CommonBase) et partent dans **un seul `writeBatch`** (≤ 450 écritures). Lecture inter-data-space possible (grants), écriture jamais.
3. **Concurrence optimiste.** Chaque document lu puis écrit porte `expectedRevision` = révision lue ; les créations `expectedRevision: null`. Conflit → rejeu complet de la commande (lectures fraîches). Les invariants (stock ≥ réservé ≥ 0, unicité SKU/code, liaison consommation unique) sont donc vérifiés sur un état cohérent.
4. **Idempotence dans le lot.** L'enregistrement `cp_idempotency` (clé = hash(data space, commande, clé client)) est créé dans le même lot ; un rejeu renvoie le résultat stocké, une même clé avec un autre contenu est refusée. Les commandes qui bougent le stock ou vendent **exigent** une clé.
5. **Outbox et audit dans le lot.** Aucun événement sans changement, aucun changement sans événement.
6. **Magasin faisant foi.** Seul un adaptateur serveur de confiance (Admin SDK, ici `FirestoreAdminStorageAdapter` qui revérifie les révisions dans une transaction Firestore) est `authoritative`. LocalStorage et SDK client ne le sont jamais : mode `demo` uniquement, enregistrements `isDemo`, ventes liées à un paiement/facture refusées.
7. **Paiement externe.** Si l'application a déjà capturé un paiement et que le commit échoue, un dossier `cp_reconciliations` est ouvert et `RECONCILIATION_REQUIRED` est levé. Le SDK ne rembourse ni ne re-débite ; le rejeu du commit avec la même clé est sûr.

## Conséquences

- (+) Atomicité réelle sur un seul data space avec les primitives existantes de CommonBase, sans dépendance à un SGBD.
- (+) Même comportement en local (démo/tests, vrai `LocalStorageAdapter`) et sur le serveur.
- (−) Pas de transaction couvrant plusieurs data spaces : un transfert inter-locataires passerait par deux commandes et un rapprochement (hors V1).
- (−) Les requêtes à deux filtres (ex. `variantId` + `siteId`) exigent des index composites Firestore.
- (−) La portée cloud **par utilisateur** de CommonBase ne permet pas un catalogue partagé entre utilisateurs côté client : le mode live passe par le serveur (Admin SDK). Une portée « data space partagé » dans CommonBase est une évolution souhaitable (voir LIMITATIONS).
- (−) Débit d'écriture borné par la contention sur les documents de solde chauds (une ligne par site/emplacement/variante/lot).

## Alternatives écartées

- Stock calculé uniquement depuis les mouvements (sans solde) : lecture coûteuse et réservation non atomique.
- Écrire directement dans Firestore sans CommonBase : contraire à la spec (CommonBase obligatoire) et duplication des enveloppes/règles.
- Compteurs distribués (shards) : prématuré pour V1, complexifie la réconciliation.
