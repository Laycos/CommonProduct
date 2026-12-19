# Guide matériel

> Aucun de ces réglages n'a été validé sur du matériel physique dans cette version (voir [LIMITATIONS](LIMITATIONS.md)). Ils décrivent la configuration attendue par le SDK.

## Douchettes (lecteurs USB/Bluetooth en mode clavier HID)

- **Mode clavier (HID keyboard wedge)**, disposition clavier identique à celle du poste (AZERTY/QWERTY) — sinon les chiffres sont mal saisis.
- **Suffixe `Entrée`** (CR) après chaque lecture ; `Tab` est accepté (`suffix: "Tab"`).
- **Préfixe AIM activé si possible** (`]E0`, `]C1`…) : le SDK le retire et en déduit la symbologie.
- **GS1-128** : programmer la transmission du séparateur GS (FNC1) ; s'il arrive sous forme d'une touche (ex. `F8`), la déclarer : `groupSeparatorKey: "F8"`.
- Désactiver la répétition automatique (« same code delay ») : **chaque lecture doit produire un code**. Le SDK compte deux lectures du même article comme deux unités (`seq` distinct) ; `duplicateWindowMs` peut filtrer les doubles involontaires si nécessaire.
- Intégration :
  - **champ dédié** (recommandé) : `new HidScanner({ onScan }).attachToField(input)` — l'`Entrée` ne soumet pas le formulaire ;
  - **global** : `attachGlobal(document)` ; les frappes plus lentes que `interKeyMs` (50 ms) sont ignorées, ainsi que la saisie dans d'autres champs (sauf ceux marqués `data-scan-target`).

## Caméra

- Contexte sécurisé obligatoire (**HTTPS** ou `localhost`) et autorisation de l'utilisateur.
- Décodeur natif `BarcodeDetector` (Chrome/Edge Android, ChromeOS, macOS récents) ; sinon repli `@zxing/library` (dépendance optionnelle, chargée à la demande).
- Aucune image n'est envoyée ni stockée ; `stop()` libère toutes les pistes (le voyant caméra s'éteint).
- Un code maintenu dans le champ ne déclenche qu'**une** lecture ; il se réarme quand plus aucun code n'est vu pendant `rearmMs` (1,5 s), ou par `rearm()` pour compter une seconde unité identique.
- Éclairage : éviter les reflets sur films plastiques ; distance 10–25 cm ; préférer la caméra arrière (`facingMode: "environment"`).

## Imprimantes d'étiquettes

- Impression par la **boîte de dialogue du système** (`BrowserPrintAdapter`, iframe cachée) : pas d'impression silencieuse, pas de pilote spécifique.
- Régler **échelle 100 % / « taille réelle »**, marges nulles, et le format du support :
  - rouleau thermique **50×30 mm** (`thermal50x30`, module 0,25 mm — compatible 203 dpi) ;
  - étiquette gondole **70×35 mm** (`shelf70x35`, module 0,33 mm = taille nominale EAN) ;
  - planche **A4 3×8** (70×37 mm) : `renderLabelDocument(labels, LABEL_TEMPLATES.a4_3x8, { sheet: { columns: 3, rows: 8 } })`.
- Symbologies : EAN-13/EAN-8/UPC-A pour les GTIN valides, **Code 128** pour les codes internes (jamais d'EAN inventé). Zones de silence incluses dans le SVG.
- Thermique 203 dpi : 1 point ≈ 0,125 mm ; un module de 0,25 mm = 2 points exacts. Pour 300 dpi, utiliser 0,254 mm (3 points).

## Procédure de validation physique (à exécuter avant mise en production)

1. Imprimer une étiquette de chaque gabarit pour : un EAN-13 (`4006381333931`), un EAN-8 (`96385074`), un code interne (`N4A-…`).
2. Relire chaque étiquette avec **chaque modèle de douchette** du parc, à 5 cm et 20 cm, 10 lectures : 10/10 attendues, code identique au SKU attendu (`barcode.resolve` → `RESOLVED`).
3. Mesurer la largeur imprimée d'un EAN-13 en 70×35, zones de silence comprises (113 modules) : 37,29 mm ±2 % (module 0,33 mm). Sinon : échelle d'impression incorrecte.
4. Lire deux fois le même article : le panier doit afficher 2 unités.
5. Caméra : ouvrir/fermer 5 fois, vérifier que le voyant s'éteint ; maintenir un code 5 s → 1 seule lecture.
6. Consigner modèle, firmware, OS/navigateur, résultat dans le registre de validation matériel.
