# 10 — `mdb upgrade`

**Status:** open
**Priority:** P0
**Effort:** M
**Component:** `packages/mdb` — `lib/upgrade.ts` (nouveau), `lib/cli.ts`, `lib/install.ts`
**Doc:** https://docs.percona.com/percona-server-for-mongodb/8.0/install/minor-upgrade.html ·
[upgrade-from-mongodb](https://docs.percona.com/percona-server-for-mongodb/8.0/install/upgrade-from-mongodb.html) ·
[upgrade-from-70](https://docs.percona.com/percona-server-for-mongodb/8.0/install/upgrade-from-70.html)

## Ce qu'il faut

Aujourd'hui, mettre à jour = `mdb install` (qui réinstalle par-dessus). Pas de commande `upgrade` propre, pas de
cas « Community → PSMDB en place », pas de rolling restart en replica set.

Les trois procédures de la doc :

| Cas | Procédure |
| --- | --- |
| Mineure (8.0.x → 8.0.y) | `systemctl stop mongod` → apt install des paquets → `systemctl start mongod` |
| Replica set | rolling restart : un nœud après l'autre, le cluster reste opérationnel (toujours passer les secondaires d'abord, le primary en dernier — `rs.stepDown()` avant pour le primary) |
| Community → PSMDB en place | sauvegarder `/etc/mongod.conf` (`mv … .bkp`), stop, purger les paquets `mongodb-org*`, installer PSMDB (`percona-release enable psmdb-80` + `percona-server-mongodb`), recréer `mongod.conf`, start, confirmer avec `buildInfo.psmdbVersion` |

## Config / options (idée)

```bash
mdb upgrade [--version 8.0.x] [--edition percona] [--dry-run] [--yes]
```

- `--edition percona` sur une install `mongodb` = la migration in-place Community → PSMDB (le cas
  `upgrade-from-mongodb`) — purger `mongodb-org*` après backup de `/etc/mongod.conf`, puis installer PSMDB.
- `--version 8.0.12` : apt install des paquets à cette version (pin).
- `replicaSet.name` défini → mode rolling : stop → apt → start **nœud par nœud**, et attendre que le nœud
  soit secondaire/primary en état `SECONDARY`/`PRIMARY` avant de passer au suivant.
- Avant tout : un `mdb backup` collecté (le plan n'inclut pas la sauvegarde, on la suggère : « fais `mdb backup`
  avant »), et `mongod` doit tourner.
- Après : vérifier `buildInfo` (`psmdbVersion` pour PSMDB — la doc : « To see which version … check the value of
  the `psmdbVersion` key in the output of the `buildInfo` database command »).

## Acceptation

- `mdb upgrade --dry-run` sur une install 8.0 : plan `stop → apt-get install --only-upgrade` → `start`, un seul nœud
  → 3 étapes ; en replica set → par membre.
- `mdb upgrade --edition percona --dry-run` : backup de `mongod.conf`, purge `mongodb-org*`, repo PSMDB
  (`percona-release enable psmdb-80`), install `percona-server-mongodb`, `mongod.conf` adapté (les clés
  `[psmdb]`), start + check `psmdbVersion`.
- Tests : plan généré pour les 3 cas, idempotence (déjà à jour → « already at 8.0.12 »), garde-fou d'édition.
