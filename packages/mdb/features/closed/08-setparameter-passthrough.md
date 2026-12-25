# 08 — `setParameter` générique (table TOML libre)

**Status:** closed (2026-12-24)
**Priority:** P1
**Effort:** S
**Component:** `packages/mdb` — `lib/config.ts`, `lib/mongodConf.ts`, `lib/cli.ts`, `tests/setparameter.test.ts`
**Doc:** https://docs.percona.com/percona-server-for-mongodb/8.0/set-parameter.html

## Ce qu'il faut

La doc « Tune parameters » liste des paramètres serveur qui ne méritent pas chacun une clé TOML
(`diagnosticDataCollectionEnableSystemMetricsDisks`, `…Mounts`, etc.). Aujourd'hui `setParameter` n'est écrit
que par `psmdbDoc()` pour `authenticationMechanisms` / `awsStsHost`.

Il faut un passe-plat qui couvre tous les paramètres sans code par paramètre — **en TOML natif**, pas une
chaîne JSON à échapper : une table libre `[mongod.setParameter]`, une clé par paramètre.

```yaml
# mongod.conf généré
setParameter:
  diagnosticDataCollectionEnableSystemMetricsDisks: false
  storage.oplogSizeMB: 10240
  logComponentVerbosity:
    verbosity: 1
```

## Config

```toml
[mongod.setParameter]
diagnosticDataCollectionEnableSystemMetricsDisks = false
"storage.oplogSizeMB" = 10240                 # nom pointé → clé TOML entre guillemets
logComponentVerbosity = { verbosity = 1 }     # valeur document → table imbriquée (ou [mongod.setParameter.logComponentVerbosity])
```

- **Table libre** : n'importe quelle clé sous `mongod.setParameter`, valeurs booléen / nombre / chaîne /
  table imbriquée (refuser les tableaux et les dates).
- **Nom de paramètre** : `^[A-Za-z][A-Za-z0-9._]*$` — les noms pointés sont mis entre guillemets par le TOML
  (vérifié : `Bun.TOML` parse et re-stringify `"storage.oplogSizeMB"` sans le casser en sous-table).
- `parseConfig()` : `mongod.setParameter` est le seul chemin **hors `CONFIG_KEYS`** — la boucle de validation
  saute ce sous-objet et le passe à un validateur dédié.
- `formatConfig()` : la table est réécrite telle quelle (`[mongod.setParameter]` + sous-tables).
- `mongodConf()` : fusionne la table dans `setParameter` **sans écraser** ce que `psmdbDoc()` a posé
  (`authenticationMechanisms`, `awsStsHost`) → une clé en conflit = erreur explicite (`SETPARAMETER_CONFLICT`).
- Pas de validation sémantique : un nom inconnu est refusé par `mongod` au démarrage, pas par `mdb`.

### CLI — `config get/set` avec les noms pointés

Le chemin après le préfixe est le **nom du paramètre**, points compris :

```bash
mdb config set mongod.setParameter.diagnosticDataCollectionEnableSystemMetricsDisks false
mdb config set mongod.setParameter.storage.oplogSizeMB 10240
mdb config get mongod.setParameter.storage.oplogSizeMB
```

Règle de découpage : si la clé commence par `mongod.setParameter.`, tout le reste est le nom du paramètre
(pas de `split(".")` aveugle). Valeur → booléen si `true`/`false`, nombre si numérique, sinon chaîne.
`mdb config show` affiche la table.

## Acceptation

- `mdb config set mongod.setParameter.storage.oplogSizeMB 10240` → dans le TOML :
  `"storage.oplogSizeMB"` sous `[mongod.setParameter]` ; dans `mongod.conf` :
  `setParameter: { storage.oplogSizeMB: 10240 }`.
- `mdb config set mongod.setParameter.diagnosticDataCollectionEnableSystemMetricsDisks false` → booléen
  `false` dans `mongod.conf`.
- Un paramètre plus `authenticationMechanisms` (déjà géré par `[psmdb]`) → `SETPARAMETER_CONFLICT`.
- Nom invalide (`foo bar`, `foo;id`) refusé (`CONFIG_INVALID`) ; une valeur tableau refusée.
- Round-trip : `parseConfig(formatConfig(config))` conserve la table, noms pointés compris.
- Tests : parse, format, rendu `mongod.conf`, fusion + conflit, `config set/get` pointé.

## Résolution (2026-12-24)

- **`lib/config.ts`** — `mongod.setParameter: Record<string, unknown>` dans `MdbConfig` (défaut `{}`) ;
  `SETPARAMETER_PREFIX = "mongod.setParameter."`, `SETPARAMETER_NAME_RE = /^[A-Za-z][A-Za-z0-9._]*$/` ;
  `setSetParameterEntry()` valide le nom et la valeur (`isValidSetParameterValue` : booléen, nombre fini,
  chaîne, document imbriqué — refuse tableau, null, Date et toute instance de classe) ;
  `coerceSetParameterCli()` mappe la chaîne CLI (`true`/`false`/`null`, nombre, JSON `{…}`/`[…]` sinon chaîne) ;
  `parseConfig()` saute le sous-objet `mongod.setParameter` dans la boucle `CONFIG_KEYS` et le passe au
  validateur dédié ; `formatConfig()` réécrit la table (absente du TOML quand vide) ; `getConfigValue` /
  `setConfigValue` acceptent le chemin pointé `mongod.setParameter.<nom>` (tout ce qui suit le préfixe est le
  nom du paramètre, points compris).
- **`lib/mongodConf.ts`** — la table est fusionnée dans `setParameter`, par-dessus ce que `psmdbDoc()` a posé ;
  une clé déjà possédée par `[psmdb]` (`authenticationMechanisms`, `awsStsHost`) lève `SETPARAMETER_CONFLICT`.
- **`lib/cli.ts`** — `displayValue()` sérialise un objet en JSON (`config get` d'un paramètre document) au lieu
  de `[object Object]` ; `mdb config set mongod.setParameter.<nom> <valeur>` / `config get` fonctionnent par
  le chemin pointé existant.
- **Tests** — `tests/setparameter.test.ts` (10) : défaut vide, parse (booléen, nom pointé entre guillemets,
  table imbriquée), round-trip TOML, coercition CLI, get pointé, nom/tableau/null/Date refusés, rendu
  `mongod.conf`, fusion avec `[psmdb]`, conflit, vide = rien. **251 pass / 17 fichiers**, tsc 0.
- **README** — section `[mongod]` : tableau libre `[mongod.setParameter]` documenté dans la config TOML.

## Note — config passée en JSON (2026-12-24)

Le même jour, la config est passée de TOML à **JSON + `$schema`**. Le principe ne change pas : `mongod.setParameter`
est un objet libre (`"setParameter": { "storage.oplogSizeMB": 10240 }`), validé de la même façon (nom
`^[A-Za-z][A-Za-z0-9._]*$`, valeurs booléen / nombre / chaîne / objet imbriqué), fusionné dans `setParameter` de
`mongod.conf`, avec le même `SETPARAMETER_CONFLICT` contre `psmdb`. Les clés pointées sont de simples clés JSON
(plus de guillemets à écrire). Le schéma expose ce bloc en `additionalProperties: { type: [boolean, number, string, object] }`.
