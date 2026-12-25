# 14 — `mdb user add / list / drop`

**Status:** closed (2026-12-24)
**Priority:** P1
**Effort:** M
**Component:** `packages/mdb` — `lib/users.ts` (nouveau), `lib/cli.ts`
**Doc:** https://docs.percona.com/percona-server-for-mongodb/8.0/enable-auth.html

## Ce qu'il faut

`mdb install` crée l'admin `auth.username` (rôle `root`) et le user de backup (`backup` + `restore`), point.
Pour tout autre utilisateur (une app, un lecteur BI, un admin de base…), il faut ouvrir `mongosh` à la main.

## Commandes (idée)

```bash
mdb user add app_user --db appdb --role readWrite --password '…'
mdb user list [--db admin]
mdb user drop app_user --db appdb [--yes]
mdb user grant app_user --db appdb --role dbAdmin
```

- **rôles** : les rôles built-in MongoDB (`read`, `readWrite`, `dbAdmin`, `dbOwner`, `clusterMonitor`,
  `userAdmin`, `root`, `backup`, `restore`), plus les rôles custom (`--role 'myRole@otherDb'`) ;
  validés (regex sur le nom, pas d'injection dans le script `mongosh`).
- **mot de passe** : `--password`, sinon demandé interactivement, sinon généré (`crypto.randomBytes`)
  et affiché une fois ; jamais dans l'historique shell si demandé interactivement.
- **connexion** : `--username` / `auth.username` + `auth.password` ou `mdb secret get auth.password`,
  sur `auth.db` (`--authenticationDatabase`), avec l'option `--host`/`--port` comme `shell`.
- `list` : `db.getSiblingDB(db).getUsers()` → tableau `nom, db, roles`.
- `drop` : `db.getSiblingDB(db).dropUser(name)` avec confirmation (refuser de supprimer `auth.username`).

Les scripts sont des `mongosh --eval` générés (comme `createAdminUserCommand`), testables sur la chaîne.

## Acceptation

- `mdb user add …` génère un `createUser` correct (JSON.stringify des champs, shellQuote du script).
- `mdb user list` lance `getUsers()` et formate le résultat.
- `drop` demande confirmation (`--yes` pour sauter), refuse l'admin configuré.
- Tests : commandes générées, validation des noms/rôles, garde-fou admin.

## Résolution

- **`lib/users.ts`** (nouveau) — `BUILTIN_ROLES`, `assertUserName` (`USER_NAME_INVALID`),
  `assertDatabaseName` (`USER_DB_INVALID`), `parseUserRole` / `parseUserRoles` (`readWrite`,
  `readWrite@appdb`, rôles custom `role@db` ; `USER_ROLE_INVALID`), `generateUserPassword` (24 chars
  base64url), `assertNotAdminUser` (`USER_ADMIN_PROTECTED`), `userAdminAuth` (credentials admin si
  `auth.enabled` ou replica set, sinon rien ; `$MDB_ADMIN_PASSWORD` en repli), `userCommand`,
  `createUserScript` / `createUserCommand`, `listUsersScript` / `listUsersCommand` (`getUsers()` → ligne JSON),
  `dropUserScript` / `dropUserCommand`, `grantRolesScript` / `grantRolesCommand`, `parseUserList`.
- **CLI** — groupe `mdb user` : `add <name> --db <db> --role <r>… [--password <p>]`, `list [--db]`,
  `drop <name> [--db] [--yes]`, `grant <name> --db <db> --role <r>…` ; `--host` / `--port`.
  Sans `--password`, un mot de passe aléatoire est généré et affiché une fois.
- **Sécurité** — noms/rôles/DB validés avant interpolation dans le script ; champs `JSON.stringify` ;
  `drop` refuse `auth.username`.
- **Tests** — `tests/users.test.ts` (11) : validation noms/db/rôles (injections refusées), rôles répétés /
  virgules, mot de passe généré, script `createUser`, credentials avec/sans auth, `$MDB_ADMIN_PASSWORD`,
  `getUsers()`, `drop`/`grant`, garde admin, `parseUserList`.
- **Vérifié CLI** (mongosh factice) : `user add` (mdp fourni et généré), `user list`, `user drop`
  (admin refusé), `user grant`, rôle invalide refusé.
- **README** — section « Users — `mdb user` » + lignes du tableau des commandes.
