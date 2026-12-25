# 13 — `mdb status` avec ping mongosh

**Status:** closed (2026-12-24)
**Priority:** P1
**Effort:** S
**Component:** `packages/mdb` — `lib/service.ts`, `lib/shell.ts` (`pingCommand`), `lib/cli.ts`
**Doc:** —

## Ce qu'il faut

`mdb status` ne fait aujourd'hui que `systemctl status mongod --no-pager` + affiche la chaîne de connexion.
Il ne dit pas si la base **répond vraiment** (le service peut être `active` et mongod bloqué, en démarrage, ou
en erreur d'auth).

`lib/shell.ts` expose déjà `pingCommand(config)` — `mongosh --eval "db.getSiblingDB('admin').runCommand({ping: 1}).ok"`
avec host/port/credentials — mais il **n'est branché nulle part**.

## Ce qu'il faut faire

- Dans `status` : après `systemctl status`, lancer le ping et afficher `✓ MongoDB répond (ping)` ou
  `✗ pas de réponse (timeout/erreur)` + exit code non nul si pas de réponse.
- Timeout court (`--eval` avec `mongosh` : ajouter un délai — `mongosh` a un timeout de connexion de 10 s
  par défaut ; on peut passer `--quiet` et un `connectTimeoutMS` via l'URI ou l'option).
- Avec `auth.enabled` : utiliser les credentials (lecture de `auth.username`/`auth.password` ou le secret
  `mdb secret get auth.password`) ; si mot de passe inconnu, dire « ping non testé (pas de mot de passe) »
  au lieu d'échouer.
- Option `--no-ping` pour garder le comportement actuel si mongosh n'est pas installé.

## Acceptation

- `mdb status` affiche l'état du service **et** une ligne de ping (`ok` / `KO`).
- Exit code 0 seulement si le service est actif **et** le ping répond.
- Sans `mongosh` installé : message clair, pas de crash.
- Tests : la commande ping générée avec/sans auth, le flux de sortie dans `status`.

## Résolution

- **`lib/shell.ts`** — `pingCommand(config, {timeoutSeconds})` : `timeout N mongosh … --eval
  "db.getSiblingDB('admin').runCommand({ping: 1}).ok"` (préfixe `timeout` seulement si `timeoutSeconds`).
- **`lib/status.ts`** (nouveau) — `PING_TIMEOUT_SECONDS = 15`, `pingServer(config, {password, timeoutSeconds,
  exec})` → `{state: ok|fail|skipped, detail, command}` : `1` = ok ; `skipped` si `auth.enabled` sans mot de
  passe ou `mongosh` absent (code 127) ; `fail` sinon (timeout 124, refus de connexion…) ; `pingLine(result)`
  → `✓ …` / `✗ …` / `! ping not tested — …`.
- **CLI** — `mdb status [--no-ping]` : `systemctl status`, connexion, puis la ligne de ping ; mot de passe
  résolu `auth.password` → `getSecret("auth.password")` → `MDB_ADMIN_PASSWORD`. Exit 0 seulement si le service
  est actif **et** le ping répond.
- **Tests** — `tests/status-ping.test.ts` (8) : commande avec/sans timeout, credentials, `1` → ok, timeout/refus
  → fail, `0` → fail, skip sans mot de passe, mongosh absent, `auth.password`.
- **Vérifié CLI** (shims `mongosh`, `timeout`, `systemctl`) : `mdb status` → `✓ MongoDB responded (ping)`,
  `--no-ping` → état du service seul.
- **README** — section « Pinging the server — `mdb status` ».
