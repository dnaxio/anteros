# 16 — `mdb deploy` : préflight ssh + rollback

**Status:** open
**Priority:** P2
**Effort:** S
**Component:** `packages/mdb` — `lib/deploy.ts`, `lib/cli.ts`
**Doc:** —

## Ce qu'il faut

`mdb deploy` enchaîne aujourd'hui, pour chaque hôte : `scp` config → `scp` keyfile → `ssh mdb install`.
Deux manques :

1. **Aucun préflight** : si ssh ne répond pas sur `mongo2`, on l'apprend à la 3ᵉ étape du 2ᵉ hôte — après avoir
   déjà modifié `mongo1`. Un test de connexion + sudo + présence de `mdb` **avant** le premier scp évite un
   déploiement à moitié fait.
2. **Pas de rollback** : si l'install échoue au milieu (ex. `mdb install` step 7), il n'y a pas de retour
   arrière. Un hôte laissé dans un état intermédiaire (config remplacée, keyfile poussé) est à réparer à la main.

## Ce qu'il faut faire

Préflight par hôte, avant tout envoi :
```bash
ssh -p <port> -o BatchMode=yes -o ConnectTimeout=10 <target> 'command -v mdb && sudo -n true'
```
Rapport `✓ root@mongo2 — ssh ok, mdb trouvé, sudo ok` / `✗ … (raison)` ; **on n'envoie rien** si un hôte échoue
(option `--force` pour passer outre).

Rollback :
- sauvegarder sur l'hôte le `remoteConfig` existant avant de l'écraser (`/tmp/mdb-config.toml.backup-<date>`,
  voire `sudo cp /etc/mdb/config.toml …` si présent) ;
- si une étape échoue pour un hôte, proposer la réinstallation de la config précédente (`--rollback` ou
  automatique quand on l'a lue) ;
- au moins : afficher clairement l'état de chaque hôte (`config env.`, `keyfile env.`, `install KO`).

## Acceptation

- `mdb deploy --dry-run` affiche le préflight **avant** les scp.
- Un hôte injoignable → aucun `scp`/`ssh` d'install n'est lancé sur les autres.
- Un échec d'install par hôte laisse la copie de l'ancienne config sur l'hôte et le dit dans le bilan.
- Tests : préflight simulé (succès/échec), ordre des étapes, bilan par hôte.
