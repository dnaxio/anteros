# 06 — Cache LDAP `userToDN`

**Status:** open
**Priority:** P2
**Effort:** S
**Component:** `packages/mdb` — `lib/psmdb.ts`, `lib/config.ts`
**Doc:** https://docs.percona.com/percona-server-for-mongodb/8.0/ldap-parameters.html

## Ce qu'il faut

Quand `security.ldap.userToDNMapping` est configuré (déjà dans `[psmdb]` : `ldapUserToDNMapping`), Percona met
en cache le résultat du mapping pour réduire les allers-retours vers le serveur LDAP. Deux paramètres serveur
contrôlent ce cache :

```yaml
setParameter:
  ldapUserToDNCacheTTLSeconds: 30      # défaut 30 ; 0 = désactive le cache
  ldapUserToDNCacheSize: 10000         # défaut 10000 ; 0 = désactive le cache
```

## Config

```toml
[psmdb]
ldapUserToDNCacheTTLSeconds = 30
ldapUserToDNCacheSize = 10000
```

- Deux kinds nouveaux : `integer0` (déjà existant) pour les deux, bornes raisonnables (TTL 0..86400,
  taille 0..1 000 000).
- Écrits dans `setParameter` avec `authenticationMechanisms` (même bloc) quand LDAP est activé.
- Garde-fou : sans `ldapServers`, ces clés n'ont pas de sens → warning ou refus ?

## Acceptation

- Avec `ldapServers` + les deux valeurs : `mongod.conf` contient `setParameter.ldapUserToDNCacheTTLSeconds` et
  `setParameter.ldapUserToDNCacheSize`.
- Valeurs par défaut (30 / 10000) : rien d'ajouté.
- Tests : rendu, bornes.
