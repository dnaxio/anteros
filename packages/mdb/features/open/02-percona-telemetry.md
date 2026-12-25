# 02 — Télémétrie Percona

**Status:** open
**Priority:** P0
**Effort:** M
**Component:** `packages/mdb` — `lib/psmdb.ts`, `lib/config.ts`, `lib/install.ts`, `lib/cli.ts`
**Doc:** https://docs.percona.com/percona-server-for-mongodb/8.0/telemetry.html

## Ce qu'il faut

Les paquets Percona activent par défaut une collecte de télémétrie (agent + subsystem). Sur un serveur qu'on
déploie soi-même, ça doit être **opt-in** : `mdb` doit pouvoir la couper au moment de l'install.

Deux composants à désactiver, la doc dit explicitement qu'il faut faire les deux :

1. **Telemetry agent** — via la variable d'environnement au moment de l'`apt install` :
   `PERCONA_TELEMETRY_DISABLE=1 apt install percona-server-mongodb`
   puis, après l'install : `systemctl disable --now percona-telemetry-agent`.
2. **Telemetry subsystem** — `setParameter.perconaTelemetry: false` dans `mongod.conf`.

## Config

```toml
[psmdb]
telemetry = false        # défaut : true (comportement des paquets Percona)
```

- `telemetry = false` → l'étape `apt-get install` passe `PERCONA_TELEMETRY_DISABLE=1` devant la commande,
  `setParameter.perconaTelemetry: false` est écrit dans `mongod.conf`, et une étape `systemctl disable --now
  percona-telemetry-agent || true` est ajoutée après l'install.
- `telemetry = true` (défaut) → rien de plus (le paquet décide).
- Non applicable à l'édition `mongodb` (n'existe pas côté MongoDB Community) — `psmdbFeatures()` ignore la clé
  pour `mongodb`, pas de `PSMDB_EDITION` pour ce cas précis (ou accepté sans effet).

## Fichiers

- `lib/install.ts` — `installCommand()` (préfixer par l'env) et `installPlan()` (nouvelle étape après `install`).
- `lib/psmdb.ts` — `psmdbDoc()` (`setParameter.perconaTelemetry`), `psmdbSteps()`.
- `lib/config.ts` — clé `psmdb.telemetry` (boolean).

## Acceptation

- `install --dry-run` avec `psmdb.telemetry = false` (édition percona) : la commande d'install contient
  `PERCONA_TELEMETRY_DISABLE=1`, une étape `percona-telemetry-agent` est planifiée, et le `mongod.conf` contient
  `perconaTelemetry: false` sous `setParameter`.
- Défaut inchangé : aucune de ces modifications sans la clé à `false`.
- Tests : `installCommand`, `mongodConf`, `psmdbSteps`.
