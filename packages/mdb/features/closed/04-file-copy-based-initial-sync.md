# 04 — File copy based initial sync (FCBIS)

**Status:** closed (2026-12-24)
**Priority:** P1
**Effort:** S
**Component:** `packages/mdb` — `lib/psmdb.ts`, `lib/config.ts`
**Doc:** https://docs.percona.com/percona-server-for-mongodb/8.0/fcbis.html

## Ce qu'il faut

Quand un nouveau membre rejoint un replica set, il reçoit les données par un *initial sync*. Percona propose un
initial sync par **copie de fichiers** (FCBIS) — beaucoup plus rapide que le synchronisation logique sur les
gros volumes (500 Go+).

Une seule clé, réglable **au démarrage seulement** :

```yaml
setParameter:
  initialSyncMethod: fileCopyBased
```

Prérequis (doc) : moteur WiredTiger des deux côtés, Percona 8.0.12-4+ (dispo dans tous les paquets depuis
8.0.16-5).

## Config

```toml
[psmdb]
initialSyncMethod = "logical"   # logical (défaut) | fileCopyBased
```

- `psmdb.initialSyncMethod` : enum `logical` / `fileCopyBased` ; `logical` n'écrit rien dans `mongod.conf`
  (défaut MongoDB), `fileCopyBased` écrit `setParameter.initialSyncMethod: fileCopyBased`.
- Garde-fou d'édition : `PSMDB_EDITION` si `fileCopyBased` avec l'édition `mongodb`.
- Contrainte doc : seulement un membre de replica set qui fait un initial sync — pas de validation possible
  côté config, à documenter.

## Acceptation

- `mdb config set psmdb.initialSyncMethod fileCopyBased` puis `mongod.conf` contient
  `setParameter.initialSyncMethod: fileCopyBased`.
- `logical` : rien de plus que le `mongod.conf` habituel.
- Refusé (`PSMDB_EDITION`) sur l'édition `mongodb`.
- Test : rendu `mongodConf` + garde-fou.

## Résolution

- **`lib/config.ts`** — `psmdb.initialSyncMethod` : enum `logical | fileCopyBased` (`INITIAL_SYNC_METHODS`),
  défaut `logical` ; type, `CONFIG_KEYS`, `defaultConfig()`, `formatConfig()`.
- **`lib/psmdb.ts`** — `fileCopyBased` → `setParameter.initialSyncMethod: fileCopyBased` (`psmdbDoc`) ;
  `logical` n'écrit rien. Ajouté à `psmdbFeatures` → la garde `assertPsmdbEdition` lève `PSMDB_EDITION` sur
  l'édition `mongodb` ; ligne `Initial sync: fileCopyBased (FCBIS)` dans `psmdbSummary`.
- **Collision** — un `mongod.setParameter.initialSyncMethod` explicite face à FCBIS → `SETPARAMETER_CONFLICT`.
- **Tests** — `tests/fips-fcbis.test.ts` (6) : défaut, rendu, enum (rejets `CONFIG_INVALID`), `PSMDB_EDITION`,
  round-trip JSON + config.toml legacy → `logical`, conflit `setParameter`.
- **Vérifié CLI** — `config set psmdb.initialSyncMethod fileCopyBased` (édition percona) →
  `install --dry-run` affiche `Initial sync: fileCopyBased (FCBIS)`.
- **README** — clé dans le bloc `psmdb` + ligne du tableau des features PSMDB + paragraphe FCBIS.
