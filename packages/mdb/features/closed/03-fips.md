# 03 — FIPS compliance

**Status:** closed (2026-12-24)
**Priority:** P1
**Effort:** S
**Component:** `packages/mdb` — `lib/config.ts`, `lib/mongodConf.ts`
**Doc:** https://docs.percona.com/percona-server-for-mongodb/8.0/fips.html

## Ce qu'il faut

Percona Server for MongoDB supporte le module OpenSSL certifié FIPS (même implémentation que MongoDB
Enterprise). Une seule clé dans `mongod.conf` :

```yaml
net:
  tls:
    FIPSMode: true
```

Prérequis (doc) : TLS configuré (`net.tls.mode` différent de `disabled`, certificat présent) et le module
OpenSSL FIPS installé sur le système — `mdb` ne peut vérifier que le premier.

## Config

```toml
[tls]
mode = "requireTLS"
certificateKeyFile = "/etc/ssl/mongo.pem"
fipsMode = true
```

- `tls.fipsMode` (boolean, défaut `false`) : `net.tls.FIPSMode: true` dans `mongodConf()`.
- Refus si `fipsMode = true` et `tls.mode = "disabled"` : erreur dédiée (`FIPS_TLS_REQUIRED`), sur le modèle
  de `TLS_CERT_REQUIRED`.
- La clé est Percona (doc) : garde-fou `PSMDB_EDITION` si `fipsMode = true` avec l'édition `mongodb`.

## Acceptation

- `mdb config set tls.fipsMode true` puis `mongod.conf` contient `net.tls.FIPSMode: true`.
- `fipsMode = true` sans TLS : erreur claire.
- Test : rendu YAML, erreur.

## Résolution

- **`lib/config.ts`** — `tls.fipsMode` (boolean, défaut `false`) : type `MdbConfig`, `CONFIG_KEYS["tls.fipsMode"]`,
  `defaultConfig()`, écrit par `formatConfig()`.
- **`lib/mongodConf.ts`** — `net.tls.FIPSMode: true` quand `tls.fipsMode` ; gardes : édition `percona` obligatoire
  (`PSMDB_EDITION`), et `tls.mode` ≠ `disabled` (`FIPS_TLS_REQUIRED`, message : FIPS runs inside TLS).
- **`lib/schema.ts`** — description de la clé, `mdb.schema.json` régénéré.
- **Tests** — `tests/fips-fcbis.test.ts` (5) : défaut (rien dans le conf), rendu `FIPSMode: true` à côté du
  certificat, `FIPS_TLS_REQUIRED`, `PSMDB_EDITION` sur l'édition mongodb, round-trip JSON.
- **Vérifié CLI** — `config set tls.fipsMode true` + `install --dry-run` → `FIPS_TLS_REQUIRED` sans TLS,
  `PSMDB_EDITION` sur mongodb, plan percona OK avec TLS.
- **README** — clé `tls.fipsMode` dans le bloc de config + paragraphe FIPS dans la section PSMDB.
