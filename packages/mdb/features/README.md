# `mdb` — feature backlog (doc Percona Server for MongoDB 8.0)

Ce qui reste à prendre dans [la doc Percona 8.0](https://docs.percona.com/percona-server-for-mongodb/8.0/index.html)
après comparaison avec ce que `mdb` couvre déjà (install Community + PSMDB, `[mongod]`, `[auth]`, `[tls]`,
`[firewall]`, `[encryption]`, `[replicaSet]`, `[backup]`, `[state]`, `[psmdb]`, `[deploy]`, `keyfile`, `secret`,
`logs`, `shell`, `doctor`).

Chaque entrée est autonome : ce qu'il faut, la clé `mongod.conf`, où ça vit dans `mdb`, l'effort et les critères
d'acceptation. Une entrée prise passe dans [`open/`](open/) ; livrée, elle passe dans [`closed/`](closed/).

**Effort** : `S` ≈ < 1 j · `M` ≈ 1–3 j · `L` ≈ 1 semaine+.

## Déjà couvert

| Doc Percona | Dans `mdb` |
| --- | --- |
| Install on Debian/Ubuntu (Community + PSMDB) | `mdb install` (`edition` = `mongodb` \| `percona`, 8.0 / 8.3) |
| Percona Memory Engine | `[psmdb] storageEngine = "inMemory"` |
| Data-at-rest encryption (keyfile, KMIP, Vault) | `[encryption]` |
| Auditing / log redaction / profiler rate limit | `[psmdb] auditDestination`, `redactClientLogData`, `profilingRateLimit` |
| LDAP auth + authorization (NativeLDAP) | `[psmdb] ldapServers` … `ldapAuthzQueryTemplate` |
| Kerberos / AWS IAM | `[psmdb] kerberosKeytab`, `awsIam` |
| Hot Backup (`createBackup`) + restore | `[backup] hot` + `mdb backup restore *.tar` |
| Replica set + keyfile | `[replicaSet]` + `mdb keyfile` |
| TLS | `[tls] mode / certificateKeyFile / caFile` |
| Uninstall (packages, dbpath, dépôt) | `mdb uninstall` |

## Open — reste à faire

| # | Feature | Doc Percona | Clé / action `mongod.conf` | Où | Effort |
| --- | --- | --- | --- | --- | --- |
| [01](open/01-oidc-authentication.md) | OIDC authentication (8.0.12+) | `oidc.html` | `setParameter.authenticationMechanisms: MONGODB-OIDC` + `setParameter.oidcIdentityProviders: '[{issuer, audience, authNamePrefix, clientId, …}]'` | `[psmdb]` | L |
| [02](open/02-percona-telemetry.md) | Télémétrie Percona | `telemetry.html` | `PERCONA_TELEMETRY_DISABLE=1` à l'apt install, `setParameter.perconaTelemetry: false`, `systemctl disable percona-telemetry-agent` | `[psmdb]` | M |
| [06](open/06-ldap-usertodn-cache.md) | Cache LDAP userToDN | `ldap-parameters.html` | `setParameter.ldapUserToDNCacheTTLSeconds`, `ldapUserToDNCacheSize` | `[psmdb]` | S |
| [07](open/07-x509-client-certs.md) | x.509 client certs | `x509-ldap.html` | `net.tls.allowConnectionsWithoutCertificates` + `MONGODB-X509` dans `authenticationMechanisms` | `[tls]` | S |
| [09](open/09-ldap-sasl.md) | LDAP via SASL (legacy) | `sasl-auth.html` | `authenticationMechanisms: PLAIN,SCRAM-SHA-1` + saslauthd | `[psmdb]` | M |
| [10](open/10-upgrade.md) | `mdb upgrade` | `upgrade-from-70`, `upgrade-from-mongodb`, `minor-upgrade` | stop → apt install → start ; rolling restart en replica set | nouvelle commande | M |
| [16](open/16-deploy-preflight-rollback.md) | `deploy` préflight + rollback | — | test ssh avant, rollback si échec au milieu | `lib/deploy.ts` | S |

## Closed — livré

| # | Feature | Livrée le | Résolution |
| --- | --- | --- | --- |
| [05](../closed/05-log-rotation.md) | Log rotation | 2026-12-24 | `mongod.logRotate` (`rename` \| `reopen`) → `systemLog.logRotate`, `LOG_ROTATE_APPEND_REQUIRED` si `reopen` sans `logappend` |
| [15](../closed/15-tls-generate.md) | `mdb tls generate` | 2026-12-24 | CA + `server.pem` (SAN dérivés de la config) en une commande — remplit `tls.certificateKeyFile`/`caFile`/`mode` ; `--dir/--host/--cn/--days/--client` en avancé ; `tls.generate = auto` → étape du plan install |
| [08](../closed/08-setparameter-passthrough.md) | `setParameter` générique | 2026-12-24 | objet libre `mongod.setParameter`, fusion dans `mongod.conf`, `SETPARAMETER_CONFLICT` avec `psmdb`, `config set/get` pointé |
| [03](../closed/03-fips.md) | FIPS | 2026-12-24 | `tls.fipsMode` → `net.tls.FIPSMode: true`, `FIPS_TLS_REQUIRED` sans TLS, `PSMDB_EDITION` sur mongodb |
| [04](../closed/04-file-copy-based-initial-sync.md) | FCBIS | 2026-12-24 | `psmdb.initialSyncMethod` (`logical` \| `fileCopyBased`) → `setParameter.initialSyncMethod`, `PSMDB_EDITION` |
| [11](../closed/11-uninstall-complete.md) | `mdb uninstall` complet | 2026-12-24 | `--purge` (`/etc/mdb`, keyfiles, journal, archives, `/etc/default/mongod`), percona telemetry + `percona-release`, `uninstallKept` |
| [12](../closed/12-replica-set-add-remove.md) | `rs.add` / `rs.remove` | 2026-12-24 | `mdb rs status\|add [--force]\|remove\|stepdown`, `RS_NOT_CONFIGURED` / `RS_LAST_MEMBER` / `RS_MEMBER_INVALID` |
| [13](../closed/13-status-ping.md) | `mdb status` avec ping | 2026-12-24 | `pingServer` → `timeout 15 mongosh … runCommand({ping: 1}).ok`, `✓`/`✗`/`! ping not tested`, `--no-ping` |
| [14](../closed/14-user-management.md) | `mdb user add/list/drop/grant` | 2026-12-24 | `lib/users.ts`, scripts `createUser`/`getUsers`/`dropUser`/`grantRolesToUser`, `USER_ADMIN_PROTECTED`, rôle `role@db` |

Voir [`closed/`](closed/).

## Bascule JSON (2026-12-24)

La config n'est plus un `config.toml` mais un **`config.json` avec `$schema`** (`./mdb.schema.json`, écrit à côté
par `mdb config init` / `mdb config set`) : complétion et validation dans l'éditeur sans rien installer. Le
schéma est généré depuis `CONFIG_KEYS` (`lib/schema.ts`, `mdb config schema`). Un ancien `config.toml` reste lu
en repli. Les fiches ci-dessous gardent leurs extraits d'origine quand elles parlent de TOML : le formalisme est
désormais JSON (`"section": { "cle": valeur }`).

## Hors périmètre (à ne pas prendre)

- **Horizons** (split-DNS) — Docker / Kubernetes uniquement.
- **mongos / sharding** (`mongos-config.html`) — `mdb` gère un `mongod` (standalone ou membre de replica set).
- **`$backupCursor` / `$backupCursorExtend`** — pour Percona Backup for MongoDB (outil externe).
- **ngram text search** — niveau index (`default_language: "ngram"`), rien dans `mongod.conf`.
- Docker, tarball, build source, RHEL / Amazon Linux, SBOM, release notes.

## Template

```markdown
# NN — <titre court>

**Status:** open | closed (YYYY-MM-DD)
**Priority:** P0 | P1 | P2
**Effort:** S | M | L
**Component:** `packages/mdb` — <fichiers>
**Doc:** <lien Percona>

## Ce qu'il faut

<le besoin, la clé `mongod.conf`, les contraintes>

## Config

```toml
...
```

## Acceptation

- <critère vérifiable>
```
