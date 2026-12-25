# 11 — `mdb uninstall` complet

**Status:** closed (2026-12-24)
**Priority:** P1
**Effort:** S
**Component:** `packages/mdb` — `lib/install.ts` (`uninstallPlan`), `lib/cli.ts`
**Doc:** https://docs.percona.com/percona-server-for-mongodb/8.0/install/uninstall.html

## Ce qu'il faut

`uninstallPlan()` ne retire aujourd'hui que : timer backup, service, paquets (`mongodb-org*` ou
`percona-server-mongodb*`), dbpath + `/var/log/mongodb`, dépôt + clé GPG. Il laisse derrière lui :

| Reste sur le disque | Origine |
| --- | --- |
| `/etc/mdb/config.json` (+ `mdb.schema.json`, legacy `config.toml`) | la config JSON (copiée par `mdb deploy` ou locale) |
| `/etc/mdb/backup.env` | mot de passe du timer de backup |
| `replicaSet.keyFile` (`/etc/mongodb/keyfile`) | `mdb keyfile generate` / `mdb install` |
| `encryption.keyFile` (`/etc/mongod-keyfile`) | chiffrement au repos Percona |
| journal DuckDB (`[state].path`, `~/.local/state/mdb/mdb.duckdb`) | historique backup/restore |
| répertoire `backup.directory` (les archives) | `mdb backup` |
| `/etc/default/mongod` (ligne `KRB5_KTNAME`) | Kerberos `[psmdb]` |
| `percona-telemetry-agent` (service + paquet) | édition "percona" |
| `percona-release` (paquet + listes) | édition "percona" |

## Ce qu'il faut faire

- `uninstallPlan()` : ajouter les suppressions, **avec des choix explicites** — les données (dbpath,
  archives, journal, keyfiles) ne doivent pas disparaître par défaut sans confirmation :
  - `--purge` (ou une question interactive) : tout ce qui est listé ci-dessus ;
  - par défaut : packages + service + dépôt, mais **pas** les archives, ni le journal DuckDB, ni le keyfile.
- Pour "percona" : `systemctl disable --now percona-telemetry-agent` et `apt-get purge -y percona-release`.
  La doc dit aussi que le paquet telemetry est une dépendance obligatoire : `apt-get purge --autoremove`.
- Afficher clairement dans le `--dry-run` ce qui est supprimé ou conservé.

## Acceptation

- `mdb uninstall --dry-run` liste les étapes avec un libellé `keep` / `delete` quand ça touche aux données.
- Sans `--purge`, les archives, le journal et les keyfiles restent.
- Avec `--purge`, `/etc/mdb`, `/etc/mongodb`, le journal et le dossier backup sont supprimés.
- Édition percona : le service telemetry et `percona-release` sont retirés.
- Tests : `uninstallPlan` pour les deux éditions, avec et sans `--purge`.

## Résolution

- **`lib/install.ts`** — `UninstallOptions.purge` ; `uninstallKept(config)` (ce qui reste sans `--purge` :
  archives, journal DuckDB, keyfile replica set, keyfile chiffrement, keytab Kerberos).
- **Sans `--purge`** (inchangé pour les données) : backup timer, stop, paquets, dépôt, `data`
  (dbpath + `/var/log/mongodb`). Rien ne touche `/etc/mdb`, les keyfiles, le journal ni les archives.
- **`--purge`** ajoute `purge-config` (`sudo rm -rf /etc/mdb`), `purge-keyfiles`, `purge-journal`
  (`rm -f <journal> <journal>.wal`), `purge-backup` (`sudo rm -rf <backup.directory>`), `purge-default`
  (`/etc/default/mongod` + keytab quand Kerberos).
- **Percona** — étapes `telemetry` (`systemctl disable --now percona-telemetry-agent`, `apt-get purge -y
  percona-telemetry-agent`, `apt-get autoremove -y`) et `release` (`apt-get purge -y percona-release` +
  suppression de `/etc/apt/sources.list.d/percona-release.list`).
- **CLI** — `mdb uninstall [--purge] [--dry-run] [--yes]` ; le `--dry-run` imprime `Kept (pass --purge to delete
  them): keep … — <path>` ; question de confirmation adaptée.
- **Tests** — `tests/uninstall.test.ts` (5) : sans purge, avec purge, config minimale, `uninstallKept`, percona ;
  `tests/percona.test.ts` mis à jour (ids `stop,purge,telemetry,repo,release,data`).
- **Vérifié CLI** — `mdb uninstall --dry-run` (… + bloc `keep`) et `--dry-run --purge` (étapes 7–10 :
  `/etc/mdb`, keyfile, journal, archives).
- **README** — section « Removing MongoDB — `mdb uninstall` ».
