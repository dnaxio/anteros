# 01 — OIDC authentication (Percona 8.0.12+)

**Status:** open
**Priority:** P0
**Effort:** L
**Component:** `packages/mdb` — `lib/psmdb.ts`, `lib/config.ts`, `lib/mongodConf.ts`, `lib/cli.ts`
**Doc:** https://docs.percona.com/percona-server-for-mongodb/8.0/oidc.html

## Ce qu'il faut

Seule méthode d'authentification supportée par Percona Server for MongoDB qui manque à `mdb`.
OIDC / OAuth 2.0 : le serveur accepte des jetons JWT émis par un IdP (Okta, Microsoft Entra, Ping Identity,
Keycloak, ou tout autre fournisseur OIDC) — deux flux : *authorization code* (client avec navigateur) et
*device authentication* (serveur CLI sans navigateur).

Tout passe par un seul paramètre serveur, réglable **au démarrage seulement** :

```yaml
security:
  authorization: enabled
setParameter:
  authenticationMechanisms: MONGODB-OIDC
  oidcIdentityProviders: '[{ "issuer": "https://…", "audience": "…", "authNamePrefix": "okta", "useAuthorizationClaim": true, "authorizationClaim": "…", "clientId": "…" }]'
```

`oidcIdentityProviders` est une **chaîne** contenant un tableau JSON d'objets (plusieurs IdP possibles, dans
l'ordre de priorité ; `matchPattern` obligatoire dès qu'il y a plus d'un IdP qui supporte le flux humain).

Champs d'un IdP : `issuer` (requis, https://), `audience` (requis), `authNamePrefix` (requis), `useAuthorizationClaim`
(défaut `true`), `authorizationClaim` (requis si `useAuthorizationClaim`), `clientId` (requis si
`supportsHumanFlows`), `matchPattern`, `requestScopes`, `principalName` (défaut `sub`).

## Config

```json
{
  "psmdb": {
    "oidcIdentityProviders": "",   // JSON array [{issuer, audience, authNamePrefix, …}] — vide = OIDC désactivé
    "oidcUseAuthorizationClaim": true
  }
}
```

```bash
mdb config set psmdb.oidcIdentityProviders '[{ "issuer": "https://my-okta.okta.com", "audience": "api://mongo", "authNamePrefix": "okta", "clientId": "0zzw…", "authorizationClaim": "oidc-test" }]'
```

- `psmdb.oidcIdentityProviders` : JSON validé (kind `json`), chaque entrée doit avoir `issuer`, `audience`,
  `authNamePrefix` et `issuer` en `https://`.
- `authenticationMechanisms` doit contenir `MONGODB-OIDC` — à ajouter dans `authMechanisms()`, à côté de
  `PLAIN` / `GSSAPI` / `MONGODB-AWS`.
- Garde-fou d'édition : feature `[psmdb]` → `PSMDB_EDITION` hors `install.edition = "percona"`.
- Plusieurs IdP : accepter un chemin de fichier (`oidcIdentityProvidersFile`) ou une liste de blocs `[[psmdb.oidc]]` ?
  La config JSON permet soit une chaîne JSON (comme la doc Percona), soit un vrai tableau d'objets dans `oidcIdentityProviders` — à trancher.

## Acceptation

- `mdb config set psmdb.oidcIdentityProviders '…json…'` valide le JSON et refuse un `issuer` non https.
- `mongod.conf` généré : `setParameter.authenticationMechanisms` contient `MONGODB-OIDC` et
  `setParameter.oidcIdentityProviders` porte la chaîne JSON.
- `install --dry-run` affiche la ligne de résumé OIDC (comme LDAP/Kerberos/AWS IAM).
- Refusé (`PSMDB_EDITION`) sur l'édition `mongodb`.
- Tests : parsing/validation JSON, ajout à `authenticationMechanisms`, rendu `mongodConf`, résumé.
