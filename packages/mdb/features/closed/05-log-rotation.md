# 05 — Log rotation strategy (`systemLog.logRotate`)

**Status:** closed (2026-12-24)
**Priority:** P1
**Effort:** S
**Component:** `packages/mdb` — `lib/config.ts`, `lib/mongodConf.ts`, `lib/schema.ts`, `tests/log-rotation.test.ts`
**Doc:** https://docs.percona.com/percona-server-for-mongodb/8.0/log-rotation.html

## Ce qu'il faut

`mdb` écrit déjà `systemLog.path` / `logAppend` mais pas la stratégie de rotation. La doc Percona décrit les
deux modes de `systemLog.logRotate` :

- `rename` (défaut) : le fichier courant est renommé avec un timestamp UTC, un nouveau est créé.
- `reopen` : ferme et rouvre le fichier (pour `logrotate` externe) — **exige** `logAppend: true`.

Rotation déclenchable par `SIGUSR1` ou la commande `logRotate` (par membre, non propagée dans un replica set).

## Config

```toml
[mongod]
logRotate = "rename"    # rename (défaut) | reopen — reopen exige logappend = true
```

- `mongod.logRotate` : enum `rename` / `reopen` → `systemLog.logRotate` dans `mongodConf()`.
- `reopen` avec `mongod.logappend = false` → erreur (`LOG_ROTATE_APPEND_REQUIRED`).
- `rename` = défaut → n'écrit rien (le `mongod.conf` reste identique au défaut actuel).

## Acceptation

- `mdb config set mongod.logRotate reopen` (avec `logappend = true`) → `mongod.conf` contient
  `systemLog.logRotate: reopen`.
- `reopen` + `logappend = false` → erreur claire.
- Test : enum validée, rendu, erreur.

## Résolution

- **`lib/config.ts`** — nouvelle clé `mongod.logRotate` : enum `rename | reopen` (`LOG_ROTATE_MODES`), défaut
  `rename` ; dans `CONFIG_KEYS`, le type `MdbConfig` et `defaultConfig()` ; `formatConfig()` l'écrit dans le
  `mongod` du JSON ; `parseConfig` / `setConfigValue` / `getConfigValue` la prennent via `CONFIG_KEYS` (donc
  `mdb config set mongod.logRotate reopen`, refus `CONFIG_INVALID` hors enum).
- **`lib/mongodConf.ts`** — `systemLog.logRotate` n'est écrit que lorsque le mode n'est pas le défaut
  (`rename`) : le `mongod.conf` par défaut est inchangé ; `reopen` avec `mongod.logappend = false` lève
  `LOG_ROTATE_APPEND_REQUIRED` (message : « reopening the log file needs logAppend: true »).
- **`lib/schema.ts`** — description de la clé ; `mdb.schema.json` régénéré (enum + default `rename`).
- **Tests** — `tests/log-rotation.test.ts` (6) : défaut `rename` (conf sans `logRotate`), enum + rejets,
  rendu `systemLog.logRotate: reopen` avec `logAppend: true`, `LOG_ROTATE_APPEND_REQUIRED` pour `reopen` +
  `logappend = false` (`rename` accepté sans `logappend`), round-trip JSON, `config.toml` sans la clé →
  `rename`. **273 pass / 19 fichiers**, tsc 0, lockfile inchangé.
- **Vérifié en CLI** — `config set mongod.logRotate reopen` → `config.json` un de `"logRotate": "reopen"`,
  `install --dry-run` OK ; `config set mongod.logappend false` puis `install --dry-run` → exit 1 avec le
  message `LOG_ROTATE_APPEND_REQUIRED` ; `config set mongod.logRotate weekly` → exit 1 « must be one of
  rename, reopen ».
- **README** — `logRotate` dans le bloc `mongod` de la config, avec la note `reopen` = logrotate externe.
