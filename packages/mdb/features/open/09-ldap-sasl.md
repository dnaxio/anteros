# 09 — LDAP via SASL (legacy)

**Status:** open
**Priority:** P2
**Effort:** M
**Component:** `packages/mdb` — `lib/psmdb.ts`, `lib/config.ts`, `lib/install.ts`
**Doc:** https://docs.percona.com/percona-server-for-mongodb/8.0/sasl-auth.html

## Ce qu'il faut

La doc Percona décrit deux chemins LDAP : **NativeLDAP** (déjà dans `[psmdb]` : `ldapServers`,
`ldapAuthzQueryTemplate`, …) et **SASL** (legacy, à ne mettre en place que pour un annuaire qui l'exige).

SASL n'est pas une clé `mongod.conf` : c'est un empilement système — paquets `sasl2-bin`,
`libsasl2-modules`, `libsasl2-modules-gssapi-mit`, `saslauthd` configuré en `MECH=ldap` avec
`/etc/saslauthd.conf`, `/etc/libsasl2/mongodb.conf` (`pwcheck_method: saslauthd`,
`saslauthd_path: /var/run/saslauthd/mux`, `mech_list: plain`), permissions `/run/saslauthd`, puis côté
`mongod.conf` :

```yaml
security:
  authorization: enabled
setParameter:
  authenticationMechanisms: PLAIN,SCRAM-SHA-1
```

## Config (idée)

```toml
[psmdb.ldapSasl]     # ou [psmdb] ldapSasl = true
enabled = true
```
Pas de clé `mongod.conf` créée excepter `authenticationMechanisms: PLAIN,SCRAM-SHA-1` (à ajouter à
`authMechanisms()`).

Le reste (cf. la doc) :
- config `/etc/default/saslauthd` : `MECHANISMS="ldap"`, `START=yes` ;
- écriture de `/etc/saslauthd.conf` (serveurs LDAP, `ldap_search_base`, `ldap_filter`, `ldap_bind_dn`,
  `ldap_password`) ;
- `/etc/libsasl2/mongodb.conf` ;
- `systemctl enable --now saslauthd` ; `chmod 755 /run/saslauthd` ou `usermod -a -G sasl mongod`.

## Acceptation

- Si on l'implémente : `install --dry-run` montre les étapes (paquets, fichiers saslauthd, libsasl2, service),
  et `mongod.conf` contient `authenticationMechanisms: PLAIN,SCRAM-SHA-1`.
- Sinon : documenter dans le README que NativeLDAP est la voie recommandée et ce cas comme manuel (déjà le cas
  aujourd'hui — feature à garder « open » tant que non tranchée).

## Décision à prendre

SASL est explicitement décrit par Percona comme « example configuration suitable only to test out …
in a non-production environment ». À l'implémenter seulement si un besoin réel est exprimé — sinon la classer
« won't do » dans `closed/` avec la référence.
