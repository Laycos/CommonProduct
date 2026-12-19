# vendor/

`n4a-commonbase-0.1.0.tgz` est un `npm pack` de **CommonBase** (`Laycos/CommonBase`, commit `d263ff7`, version 0.1.0), construit sans modification, car `@n4a/commonbase` n'est publié sur aucun registre.

Il sert uniquement de **devDependency** pour les tests et le playground. Les consommateurs installent `@n4a/commonbase` (peer dependency `>=0.1.0 <0.2.0`) depuis leur propre source.

Pour le régénérer :

```bash
git clone https://github.com/Laycos/CommonBase && cd CommonBase
npm ci --ignore-scripts && npx tsc -p tsconfig.build.json && npm pack
```
