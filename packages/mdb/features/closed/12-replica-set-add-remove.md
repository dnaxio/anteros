# 12 — `rs.add` / `rs.remove` — gérer les membres après coup

**Status:** closed (2026-12-24)
**Priority:** P1
**Effort:** S
**Component:** `packages/mdb` — `lib/replicaSet.ts`, `lib/cli.ts`
**Doc:** https://www.mongodb.com/docs/v8.0/tutorial/deploy-replica-set-with-keyfile-access-control/

## Ce qu'il faut

`mdb install` initialise le replica set (`rs.initiate` avec `replicaSet.members`) mais rien pour :
- **ajouter** un membre à un set déjà initié (`rs.add("mongo4.example.net:27017")`) — la doc MongoDB note
  justement que `rs.initiate` ne s'applique pas à un set existant ;
- **retirer** un membre (`rs.remove("mongo4.example.net:27017")`).

Aujourd'hui c'est un `mongosh` à la main.

## Commandes (idée)

```bash
mdb rs status                          # rs.status() résumé (set, members, PRIMARY/secondary, santé)
mdb rs add mongo4.example.net:27017    # rs.add (en primary ; --force pour un nœud qui a déjà des données)
mdb rs remove mongo4.example.net:27017 # rs.remove
mdb rs stepdown                        # rs.stepDown() pour basculer le primary (avant un upgrade)
```

Toutes exécutées via `mongosh --host 127.0.0.1 --port…` en `--eval`, avec les credentials admin si
`auth.enabled` (comme `createAdminUserCommand`), et tournées vers le primary si on n'y est pas (le `mongosh`
d'un secondaire peut faire `rs.add` — il faut `directConnection=true`).

## Acceptation

- `mdb rs add <host:port>` génère `rs.add("…")` — validé (`memberlist`, même regex que `replicaSet.members`),
  et refuse si le replica set n'est pas configuré (`replicaSet.name` vide → erreur).
- `mdb rs remove <host:port>` refuse de retirer le dernier membre.
- `mdb rs status` / `stepdown` génèrent la bonne commande `mongosh`.
- Garde-fou : `rs.initiate` jamais rejoué par `rs add`.
- Tests : commandes générées, garde-fous, credentials si auth.

## Résolution

- **`lib/replicaSet.ts`** — `REPLICA_MEMBER_RE`, `assertReplicaSetEnabled` (`RS_NOT_CONFIGURED`),
  `assertReplicaMember` (`RS_MEMBER_INVALID`), `assertRemovableMember` (`RS_LAST_MEMBER`),
  `replicaAdminAuth` (admin creds, `$MDB_ADMIN_PASSWORD` si `auth.password` vide), `replicaCommand`,
  scripts `replicaStatusScript` / `replicaAddScript` (`--force` → `rs.reconfig(c, {force: true})` avec le
  membre ajouté) / `replicaRemoveScript` / `replicaStepdownScript(seconds)`, commandes `replica*Command`,
  `parseReplicaStatus` (lit la ligne JSON `rs.status()`).
- **CLI** — groupe `mdb rs` : `status` (défaut), `add <host:port> [--force]`, `remove <host:port>`,
  `stepdown [--seconds n]` ; options `--host`, `--port`, `--password` ; `rs.initiate` jamais rejoué.
- **Tests** — `tests/rs-manage.test.ts` (9) : garde `RS_NOT_CONFIGURED`, validation des membres,
  `rs.add` + credentials + `--force`, `--host/--port`, `rs.remove` + dernier membre, `stepdown`, parse
  `rs.status()`, `$MDB_ADMIN_PASSWORD`.
- **Vérifié CLI** (mongosh factice) : `rs add` (refus sans `replicaSet.name`, script `rs.add("…")`,
  `--force` → `rs.reconfig(c, {force: true})`), `rs remove` (dernier membre refusé), `rs status`
  (PRIMARY/SECONDARY), `rs stepdown --seconds 60`.
- **README** — section « Replica set operations — `mdb rs` » + lignes du tableau des commandes.
