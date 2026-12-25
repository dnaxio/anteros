# 15 — `mdb tls generate`

**Status:** closed (2026-12-24)
**Priority:** P2
**Effort:** S
**Component:** `packages/mdb` — `lib/tls.ts` (nouveau), `lib/cli.ts`, `lib/config.ts`, `lib/mongodConf.ts`, `lib/install.ts`, `tests/tls.test.ts`
**Doc:** https://www.mongodb.com/docs/v8.0/tutorial/configure-ssl/

## Ce qu'il faut

`[tls]` demande un `certificateKeyFile` (PEM cert+key) et un `caFile`, mais `mdb` ne sait pas les fabriquer :
aujourd'hui, `mdb install` avec TLS exige des fichiers fournis à la main.

Un générateur de certificat **auto-signé** (CA + serveur + client) avec `openssl`, comme la doc Percona x.509
(§ "Issue certificates") :

```bash
mdb tls generate [--dir /etc/ssl/mongodb] [--host localhost,127.0.0.1] [--cn mongo1.example.net] [--days 3650] [--client]
```

Produit :
- `ca.crt` + `ca.key` (autorité, 4096 bits) ;
- `server.crt` + `server.key` puis `server.pem` (cert + key concaténés, `certificateKeyFile`) ;
- optionnel `client.crt` + `client.key` (pour x.509, feature 07) ;
- fichiers en `0600` / `0400`, `chown mongodb:mongodb` si le dossier appartient à mongodb (même logique que
  `lib/keyfile.ts` : local si inscriptible, sinon `sudo`).

Un `subjectAltName` avec les `--host` (la doc MongoDB exige que le SAN contienne l'hostname du serveur).
Refus si le dossier a déjà un `server.pem` (pas d'écrasement sans `--force`), même pattern que `keyfile`.

## Lien avec `[tls]`

Après `generate`, `mdb` pourrait suggérer :

```
mdb config set tls.mode requireTLS
mdb config set tls.certificateKeyFile /etc/ssl/mongodb/server.pem
mdb config set tls.caFile /etc/ssl/mongodb/ca.crt
```

(vérifier que `certificateKeyFile` existe à `mongodConf()` — aujourd'hui seulement non vide).

## Acceptation

- `mdb tls generate --dry-run` affiche les commandes `openssl` (CA, cert, pem).
- Génère de vrais bouts de certificats (vérifiable avec `openssl verify` / `openssl x509 -text`), SAN corrects.
- Fichiers avec les bonnes permissions, pas d'écrasement sans `--force`.
- Tests : plan de commandes, permissions, garde-fou existant, validité SAN.

## Résolution

**Facile par défaut, flags en mode avancé, `tls.generate = auto` pour le plan install.**

- **`lib/tls.ts`** (nouveau) — `tlsPaths(dir)` (ca.crt/ca.key, server.crt/server.key, **server.pem**, client.*),
  `tlsDirectory` (`tls.dir`, --dir), `tlsCertFile` / `tlsCaFile` (chemin explicite ou `<tls.dir>/server.pem` /
  `ca.crt` en auto), `tlsHosts` (dérivé : `mongod.bind_ip` hors 0.0.0.0/::, `replicaSet.members` sans port,
  hostname, 127.0.0.1, localhost ; `--host` remplace), `tlsCommonName` (hostname par défaut), `tlsDays`
  (`tls.days`, 1–36500), `subjectAltName` (`IP:` pour un littéral IP, `DNS:` sinon), `stripPort`, `isIpHost`,
  `assertTlsDir` (`TLS_DIR_INVALID`), `tlsDirWritable`, `assertTlsNotExisting` (`TLS_EXISTS`),
  `tlsGenerateScript` (bash : CA 4096 `CN=mdb-ca`, cert serveur SAN via `-extfile`, `cat cert key > server.pem`,
  `chmod 600/644` ; `--client` ajoute client.pem ; garde exit 17 si `server.pem` existe sans `--force` ;
  `skipExisting` → `exit 0` pour le plan), `tlsGenerateSteps` (mode `--dry-run`).
- **Config** — `tls.generate` (`manual` par défaut | `auto`), `tls.dir` (défaut `/etc/ssl/mongodb`), `tls.days`
  (défaut `3650`). `mongodConf` : en auto → `certificateKeyFile: <dir>/server.pem`, `CAFile: <dir>/ca.crt` ;
  `tls.generate = auto` + `tls.mode = disabled` → `TLS_MODE_REQUIRED` ; en manuel sans `certificateKeyFile`
  → `TLS_CERT_REQUIRED` inchangé.
- **Plan install** — quand `tls.generate = auto` et `tls.mode ≠ disabled` : étape `tls-certificates`
  (juste avant `mongod-conf`, heredoc `sudo bash <<'EOF' … EOF`, idempotente : `server.pem` existant conservé).
- **CLI** — `mdb tls generate` : sans aucun flag → dérive tout de la config, génère, puis **remplit le config**
  (`tls.certificateKeyFile`, `tls.caFile`, et `tls.mode = requireTLS` si `disabled`) — `--no-apply` pour ne pas
  y toucher. Avancé : `--dir`, `--host`, `--cn`, `--days`, `--client` ; `--force` pour régénérer, `--dry-run`
  pour voir les commandes. Écrit localement si le dossier est inscriptible, sinon `sudo bash -c '<script>'`.
- **Tests** — `tests/tls.test.ts` (15) : dérivation (dir, hosts, CN, days), SAN, chemins auto vs explicites,
  validation (`TLS_DIR_INVALID`, jours), script (CA, SAN, bundle, `--client`, garde exit 17 / forcé /
  skipExisting), steps du dry-run, **vrais certificats openssl** (génération réelle, `openssl verify` OK, SAN +
  CN lus dans `x509 -text`), plan install (`tls-certificates` avant `mongod-conf`, heredoc, idempotent),
  rendu `mongod.conf` auto, `TLS_MODE_REQUIRED`, `TLS_CERT_REQUIRED` en manuel, round-trip config.
  **336 pass / 25 fichiers**, tsc 0, lockfile inchangé.
- **Vérifié en CLI** — `mdb tls generate --dir /tmp/...` sans autre flag : CA + server.pem + `openssl verify`
  OK (san `IP:127.0.0.1, IP:192.168.1.4, DNS:localhost`), config remplie (certificateKeyFile, caFile, mode
  requireTLS) ; 2e passage → `TLS_EXISTS` ; `--force --client` → `client.pem` ; `--host/--cn/--days --no-apply`
  → SAN/CN/30 jours, config intacte ; `tls.generate auto` + `install --dry-run` → étape 6 `tls-certificates`
  puis `certificateKeyFile: /etc/ssl/mongodb/server.pem` / `CAFile: /etc/ssl/mongodb/ca.crt`.
- **README** — clés `tls.generate` / `tls.dir` / `tls.days` dans le bloc de config, ligne du tableau des
  commandes, section « TLS certificates — `mdb tls generate` » (simple, fichiers, dérivation, avancé, auto).
