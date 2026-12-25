# 07 — x.509 client certificates (auth MONGODB-X509)

**Status:** open
**Priority:** P2
**Effort:** S
**Component:** `packages/mdb` — `lib/config.ts`, `lib/mongodConf.ts`, `lib/psmdb.ts`
**Doc:** https://docs.percona.com/percona-server-for-mongodb/8.0/x509-ldap.html

## Ce qu'il faut

`mdb` configure le TLS serveur (`certificateKeyFile`, `caFile`) mais pas l'authentification par certificat client.
La doc Percona décrit le setup x.509 : CA + certificats client, `MONGODB-X509` comme mécanisme, et le réglage
`net.tls.allowConnectionsWithoutCertificates` pour les connexions qui n'ont pas de certificat client.

```yaml
net:
  tls:
    allowConnectionsWithoutCertificates: true
setParameter:
  authenticationMechanisms: MONGODB-X509
```

## Config

```toml
[tls]
# allowConnectionsWithoutCertificates = false par défaut (TLS mutuel strict)
allowConnectionsWithoutCertificates = true
```

- `tls.allowConnectionsWithoutCertificates` (boolean) → `net.tls.allowConnectionsWithoutCertificates` dans
  `mongodConf()`. Défaut `false` (le client doit présenter un certificat) — c'est le comportement MongoDB.
- `[psmdb] clientX509 = true` ou un mécanisme dédié ? La doc PSMDB l'utilise avec LDAP ; côté `mdb`, le plus
  simple : `[auth] x509 = true` → ajoute `MONGODB-X509` à `authenticationMechanisms` (avec les mécanismes PSMDB
  s'il y en a).
- **`mdb tls generate`** (feature 15) pourrait aussi générer un CA + un certificat client.

## Acceptation

- `mdb config set tls.allowConnectionsWithoutCertificates true` → `net.tls.allowConnectionsWithoutCertificates: true`.
- `[auth] x509 = true` → `setParameter.authenticationMechanisms` contient `MONGODB-X509` (combiné avec
  PLAIN / GSSAPI / MONGODB-AWS si présents).
- Tests : rendu `mongodConf`, combinaison des mécanismes.
