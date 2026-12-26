# @anteros/mdb

`mdb` — install and manage **MongoDB 8.x** on **Debian** and **Ubuntu** Linux servers.

Two editions, and **mdb controls the versions**: it ships the install resources of two series only — **8.0**
and **8.3** — for both.

| Edition | `install.edition` | Series | Follows |
| --- | --- | --- | --- |
| **MongoDB Community Edition** | `mongodb` (default) | 8.0, 8.3 | [Install on Debian](https://www.mongodb.com/docs/v8.0/tutorial/install-mongodb-on-debian/) |
| **Percona Server for MongoDB** | `percona` | 8.0, 8.3 | [Percona 8.0](https://docs.percona.com/percona-server-for-mongodb/8.0/install/apt.html) · [Percona 8.3](https://docs.percona.com/percona-server-for-mongodb/8.3/install/apt.html) |

Percona is the one that carries **data-at-rest encryption** without an Enterprise licence. Each edition's
steps (the GPG key or `percona-release`, the APT repository, the install, the systemd unit) are a plan you
can read with `--dry-run` before it runs.

## Install

```bash
bun i @anteros/mdb@latest -g
```

Or run it through `bunx`:

```bash
bunx @anteros/mdb install
```

The binary is **`mdb`**.

## Commands

| Command | What it does |
| --- | --- |
| `mdb install [--edition <e>] [--version 8.0\|8.3] [--dry-run]` | Install MongoDB Community Edition or Percona Server for MongoDB — 8.0 or 8.3 (Debian, Ubuntu) |
| `mdb start` / `mdb stop` / `mdb restart` | Control the `mongod` systemd service |
| `mdb status [--no-ping] [--wait <s>] [--json]` | Show the service state, **ping MongoDB** with `mongosh`, print the connection string — `--wait` polls as a readiness probe, `--json` for scripts |
| `mdb apply [--dry-run] [--json]` | Converge the server to the config: rewrite `/etc/mongod.conf` only if it changed, then restart/start `mongod` (idempotent) |
| `mdb uninstall [--dry-run] [--yes] [--purge]` | Remove MongoDB, its data and the APT entry (Percona: telemetry agent + `percona-release`) — `--purge` also deletes `/etc/mdb`, the keyfiles, the journal and the archives |
| `mdb config` | Read/write the JSON configuration (`path`, `validate`, `init`, `schema`, `show`, `get`, `set`) |
| `mdb secret [set <name> <value> \| get <name> \| delete <name>]` | Credentials in the OS secret store (`Bun.secrets`) — `backup.password`, `auth.password`, `destination.password`, `destination.secretAccessKey` |
| `mdb keyfile generate [--path <file>] [--force] [--dry-run]` | Generate a replica set keyfile (756 random bytes, base64, mode 0400) |
| `mdb keyfile show` | Show the keyfile state — path, size, permissions (content hidden) |
| `mdb encryption generate [--path <file>] [--force] [--dry-run]` | Generate the Percona data-at-rest encryption key file (32 random bytes, base64, mode 0600) |
| `mdb encryption show` | Show the encryption key state — path, size, permissions (content hidden) |
| `mdb tls generate` | Generate a local CA + server certificate (`server.pem`) from the config — flags (`--dir`, `--host`, `--cn`, `--days`, `--client`) are the advanced form |
| `mdb rs status [--json]` | `rs.status()` — the set, the members and their state (PRIMARY / SECONDARY) |
| `mdb rs add <host:port> [--force]` | `rs.add()` a member (`--force` = `rs.reconfig(…, {force: true})` for a node with data) |
| `mdb rs remove <host:port>` | `rs.remove()` a member — refuses the last one |
| `mdb rs stepdown [--seconds <n>]` | `rs.stepDown()` — hand the PRIMARY role to another member |
| `mdb user add <name> --db <db> --role <r…>` | `createUser` — a user with the given role(s); password generated (printed once) when `--password` is omitted |
| `mdb user list [--db <db>] [--json]` | `getUsers()` — name, database, roles |
| `mdb user drop <name> [--db <db>] [--yes]` | `dropUser` — refuses the admin user configured in `auth` |
| `mdb user grant <name> --role <r…>` | `grantRolesToUser` — add roles to an existing user |
| `mdb deploy [--host <h>] [--parallel] [--no-bootstrap] [--dry-run] [--yes]` | Push this config (JSON + keyfile) to several servers over ssh and run `mdb install` on each |
| `mdb logs [--lines <n>] [--follow] [--journal] [--since <when>] [--grep <re>]` | Tail `mongod.log` (or `journalctl -u <service>`), filter with `--grep`, time with `--since` (journald) |
| `mdb shell [--eval <js>] [--username <u>] [--auth-db <db>] [--password]` | Open a `mongosh` on this server with the right host/port/credentials |
| `mdb doctor [--json]` | Preflight checks: OS, systemd, apt, sudo, port, disk, data directory, mongosh |
| `mdb backup` / `mdb backup run` | Archive the database now (`mongodump --archive`) and apply the retention |
| `mdb backup restore [<archive>] [--latest]` | Restore an archive (`mongorestore --archive`) — `--dry-run`, `--no-drop`, `--ns-include`, `--ns-exclude`, `--yes`; `--latest` picks the newest |
| `mdb backup send [<archive>] [--latest] [--dry-run]` | Send an archive to the backup destination — **SFTP** or **S3** (`backup.destination`) |
| `mdb backup list` | List the archives in the backup directory (newest first) |
| `mdb backup history [--limit <n>]` | Show the backup journal (DuckDB): every run, result, size, duration |
| `mdb backup install [--dry-run]` | Write the systemd service + timer for the schedule and enable the timer |
| `mdb backup uninstall [--dry-run] [--yes]` | Disable the backup timer and remove its units (archives kept) |

Global options: `--config <path>` (also accepted by every command), `-V` / `--version`, `-h` / `--help`.

## Versions and editions

**mdb chooses the versions.** It ships the install resources — the APT repository and its signing key, the
packages that make the binaries, the platforms they are published for — of **two series: 8.0 and 8.3**, for
MongoDB Community Edition and Percona Server for MongoDB alike. A patch (`8.0.12`) or a Debian revision
(`8.0.40-17.bullseye`) is **not** selectable: the repository serves the latest patch of the series.

| `install.version` | What it installs |
| --- | --- |
| `8.0` (default, `8` is an alias) | the 8.0 series — latest 8.0.x of the edition's repository |
| `8.3` | the 8.3 series — latest 8.3.x of the edition's repository |
| anything else | refused (`VERSION_INVALID` / `VERSION_UNSUPPORTED`) |

```bash
mdb install                                      # MongoDB Community 8.0 (latest 8.0.x), Debian or Ubuntu
mdb install --version 8.3                       # MongoDB Community 8.3
mdb install --edition percona                    # Percona Server for MongoDB 8.0
mdb install --edition percona --version 8.3      # Percona Server for MongoDB 8.3
mdb install --dry-run                            # print the plan, change nothing
```

Per series, the resources mdb brings:

| Series | GPG key / repo | Packages (full) | Platforms |
| --- | --- | --- | --- |
| `mongodb` 8.0 | `server-8.0.asc` → `mongodb-server-8.0.gpg`, `mongodb-org/8.0` | `mongodb-org` | Debian 12 (amd64) · Ubuntu 20.04 / 22.04 / 24.04 (amd64, arm64) |
| `mongodb` 8.3 | same key, `mongodb-org/8.3` (list `mongodb-org-8.3.list`) | `mongodb-org` | Debian 12 (amd64) · Ubuntu 20.04 / 22.04 / 24.04 (amd64, arm64) |
| `percona` 8.0 | `percona-release`, `psmdb-80` | `percona-server-mongodb` | Debian 12 / 13 · Ubuntu 20.04 / 22.04 / 24.04 (amd64, arm64) |
| `percona` 8.3 | `percona-release`, `psmdb-83` | `percona-server-mongodb` | Debian 12 / 13 · Ubuntu 22.04 / 24.04 (amd64, arm64) |

A platform the vendor does not publish for is refused **before** a step runs — MongoDB Community has no
Debian arm64 build and no Debian 13 one (`UNSUPPORTED_ARCH`, `UNSUPPORTED_OS`); Percona 8.3 has no Ubuntu
20.04 build.

`install.shell = false` / `install.tools = false` install the component packages instead of the metapackage
(MongoDB: `mongodb-org-database` + `mongodb-org-tools`; Percona: `percona-server-mongodb-server
percona-server-mongodb-mongos` + `percona-server-mongodb-tools`) — see `installCommand` in
[`lib/resources.ts`](lib/resources.ts).

## The configuration — JSON

The config file is resolved in this order:

1. `--config <path>`
2. `MDB_CONFIG=<path>`
3. a **project-local `config.json`** — searched from the current directory upwards (like a `devbox.json`); a
   `config.json` that is not an mdb config (another tool's) is skipped
4. `~/.config/mdb/config.json` (or `$XDG_CONFIG_HOME/mdb/config.json`)

`mdb.schema.json` sits next to the file. A legacy `config.toml` is still read when `config.json` is absent.

**The design rules of the config** — it answers "what do I want on this server", one key per idea:

- **one key per concept, never two** — there is no `mongod.authorization`: `auth.enabled` *is* the
  access-control switch, and `security.authorization` is derived from it (a replica set always runs with
  authorization, via `security.keyFile`);
- **`mongod.*` uses mongod.conf's own spelling** — `bindIp`, `dbPath`, `logPath`, `logAppend`,
  `maxIncomingConnections`, `wiredTigerCacheSizeGB` — what you read is what gets written;
- **one section per capability** — `tls`, `encryption`, `audit`, `profiling`, `ldap`, `kerberos`, `awsIam`,
  `replicaSet`, `backup`, `deploy` — not one `psmdb` grab-bag. The Percona-only ones need
  `install.edition = "percona"`;
- **an empty section or an `enabled: false` means off** — the defaults are a bare, safe server.

Old key names are still **read** from an existing config (never written back): `mongod.bind_ip`,
`mongod.dbpath`, `mongod.logpath`, `mongod.logappend`, `install.pin`, `mongod.authorization` (→ `auth.enabled`)
and the whole `[psmdb]` section. `mdb config get/set` accept them too and land on the current key.

```bash
mdb config init            # ~/.config/mdb/config.json + ~/.config/mdb/mdb.schema.json (global)
mdb config init ./         # ./config.json + ./mdb.schema.json in the current directory (a project config)
mdb config init ./deploy   # ./deploy/config.json
mdb config init ./my.json  # that exact file
mdb config init --local    # same as `mdb config init ./`
mdb config path            # which file would be used from here
```

**One config is read at a time** — the project file does not merge with the global one and is not synced
with it: when a project `config.json` is found, it *is* the config for commands run from that directory (or
below); the global `~/.config/mdb/config.json` is used everywhere else. Edit both if you want the same content
in two places (or copy one over the other).

A project config is picked up by every `mdb` command run from that directory **or below** — useful to commit
next to the deployment it describes. `config.json` and the global config have the same shape; `--force` overwrites
an existing one.

The config carries `"$schema": "./mdb.schema.json"` — your editor (VS Code, JetBrains, Neovim…) offers completion
and validation of every key and value with nothing to install. `mdb config init` and `mdb config set` write the
schema file; `mdb config schema [--out <file>]` prints it.

The block below is **annotated** (`//` comments) for the docs — the file written by `mdb config init` is plain JSON.

```jsonc
{
  "$schema": "./mdb.schema.json",
  "install": {
    "edition": "mongodb",          // mongodb (MongoDB Community) | percona (Percona Server for MongoDB)
    "version": "8.0",              // the series: 8.0 or 8.3 (mdb ships the resources of those two)
    "aptHold": false,              // apt-mark hold after install
    "shell": true,                 // mongosh
    "tools": true                  // mongodump / mongorestore / …
  },
  "service": {
    "name": "mongod",              // systemd unit
    "enabled": true,               // systemctl enable
    "restart": "on-failure"        // no | on-failure | always
  },
  "mongod": {                      // the server itself — these names are mongod.conf's own
    "port": 27017,
    "bindIp": "127.0.0.1",
    "dbPath": "/var/lib/mongodb",
    "logPath": "/var/log/mongodb/mongod.log",
    "logAppend": true,
    "logRotate": "rename",         // rename | reopen (reopen = external logrotate, needs logAppend = true)
    "journal": true,
    "wiredTigerCacheSizeGB": 0,    // 0 = MongoDB default (half the RAM - 1 GB)
    "maxIncomingConnections": 65536,
    "storageEngine": "wiredTiger", // wiredTiger | inMemory (Percona Memory Engine)
    "inMemorySizeGB": 0,           // Percona: size of the in-memory engine
    "redactClientLogData": false,  // Percona: hide client data in the log
    "setParameter": {              // free table — one key per MongoDB server parameter
      "diagnosticDataCollectionEnableSystemMetricsDisks": false,
      "storage.oplogSizeMB": 10240,
      "logComponentVerbosity": { "verbosity": 1 }
    }
  },
  "auth": {                        // THE access-control switch: admin user on install + authorization enabled
    "enabled": false,
    "db": "admin",
    "username": "mdb_admin",
    "password": ""                 // empty → $MDB_ADMIN_PASSWORD at install time
  },
  "tls": {                         // for a network-facing server
    "mode": "disabled",            // disabled | allowTLS | preferTLS | requireTLS
    "certificateKeyFile": "",
    "caFile": "",
    "fipsMode": false,             // Percona: net.tls.FIPSMode — needs TLS on
    "generate": "manual",          // manual | auto — auto: mdb install generates the certificates (mdb tls generate)
    "dir": "/etc/ssl/mongodb",     // where the generated certificates live (tls.generate = auto)
    "days": 3650                   // validity of the generated certificates
  },
  "firewall": {                    // ufw rules for the mongod port
    "enabled": false,
    "allow": []                    // ["10.0.0.0/8", "192.168.1.0/24"]
  },
  "encryption": {                  // data-at-rest encryption — Percona Server for MongoDB only
    "enabled": false,
    "type": "keyfile",             // keyfile | kmip | vault
    "keyFile": "/etc/mongod-keyfile",
    "kmipServerName": "",
    "kmipPort": 5696,
    "kmipServerCAFile": "",
    "kmipClientCertificateFile": "",
    "vaultServerName": "",
    "vaultPort": 8200,
    "vaultTokenFile": "",
    "vaultSecret": ""
  },
  "replicaSet": {
    "name": "",                    // empty = standalone — a name turns this server into a replica set member
    "keyFile": "",                 // shared secret (openssl rand -base64 756) — required when name is set
    "members": [],                 // ["mongo1.example.net:27017", …] — empty = this host:mongod.port
    "initialSyncMethod": "logical" // logical | fileCopyBased (FCBIS — Percona)
  },
  "audit": {                       // Percona: audit log — destination "" = off
    "destination": "",             // "" | console | file | syslog
    "format": "JSON",              // JSON | BSON (file destination)
    "path": "",                    // audit file path (destination = file)
    "filter": ""                   // JSON audit filter, e.g. '{"users.user":"tim"}'
  },
  "profiling": {                   // Percona: slow-query profiler — mode "off" = off
    "mode": "off",                 // off | slowOp | all
    "slowOpThresholdMs": 100,
    "rateLimit": 0                 // 0 = off, 1..1000 (needs mode = all)
  },
  "ldap": {                        // Percona: LDAP auth — servers "" = off
    "servers": "",                 // "ldap.example.net:389" (comma-separated)
    "transportSecurity": "none",   // none | tls
    "queryUser": "",
    "queryPassword": "",
    "userToDNMapping": "",         // JSON array of {match, substitution}
    "authzQueryTemplate": ""       // set = LDAP authorization too
  },
  "kerberos": {                    // Percona: Kerberos (GSSAPI) — keytab "" = off
    "keytab": ""
  },
  "awsIam": {                      // Percona: MONGODB-AWS authentication
    "enabled": false,
    "stsHost": ""
  },
  "backup": {                      // archive backups (mongodump --archive) on a systemd timer
    "enabled": false,
    "schedule": "weekly:sun",      // daily | weekly:<day> | monthly:first | monthly:last
    "time": "03:00",               // time of day for the schedule (HH:MM)
    "directory": "/var/backups/mdb",
    "keep": 5,                     // how many archives are kept (newest first)
    "compress": true,              // mongodump --gzip
    "hot": false,                  // Percona hot backup (createBackup) instead of mongodump
    "host": "",                    // target server — empty = this host (mongod.bindIp / 127.0.0.1)
    "port": 0,                     // target port — 0 = mongod.port
    "username": "",                // dedicated backup user (roles backup + restore) — empty = auth.username
    "password": "",                // empty → $MDB_BACKUP_PASSWORD
    "authDb": "",                  // authSource of the backup user — empty = auth.db
    "destination": [               // where each archive is sent after the dump — an ARRAY: [] = local only
      // SFTP
      {
        "type": "sftp",
        "host": "",                // sftp server
        "port": 22,
        "user": "",                // sftp user
        "identityFile": "",        // ssh -i <key>
        "password": "",            // sshpass -e; empty → MDB_DESTINATION_PASSWORD
        "directory": ""            // absolute remote directory
      }
      // S3 / S3-compatible — { "type": "s3", "bucket", "region", "endpoint", "accessKeyId",
      //   "secretAccessKey", "prefix": "mdb/", "forcePathStyle" }
    ]
  },
  "state": {                       // persistent journal (DuckDB)
    "path": ""                     // empty = $XDG_STATE_HOME/mdb/mdb.duckdb
  }
}
```

```bash
mdb config path                     # print the file path (~/.config/mdb/config.json)
mdb config init                     # write the defaults + mdb.schema.json (--force to overwrite; `mdb config init ./` for a project file)
mdb config schema                   # print the JSON Schema (--out <file> to write it)
mdb config show                     # print the effective config (JSON)
mdb config get install.version      # one key
mdb config set install.version 8.3
mdb config set mongod.port 27018
mdb config set firewall.allow "10.0.0.0/8,192.168.1.0/24"
mdb config set tls.mode requireTLS
mdb config set backup.enabled true
mdb config set backup.schedule monthly:last
mdb config set backup.keep 5
```

`set` validates every key: the version must be a MongoDB 8 version, the port an integer between 1 and 65535,
enums only accept their listed values, `firewall.allow` only accepts IP/CIDR entries, `backup.schedule` only
the named schedules (`daily`, `weekly:<day>`, `monthly:first`, `monthly:last`), `backup.keep` an integer 1–10000
and `backup.directory` an absolute path. A missing file means defaults; an unknown key or invalid JSON is refused.

### What the config drives

| Section | Effect |
| --- | --- |
| `install` | `edition` + `version` (8.0 or 8.3) pick the resources; `pin` → `apt-mark hold`; `shell` / `tools` → install the component packages instead of the metapackage (leaving mongosh / the database tools out) |
| `service` | `start`/`stop`/`restart`/`status` call `systemctl … <name>`; `enabled: false` → `systemctl start` without `enable` |
| `mongod` | written into **`/etc/mongod.conf`** (`systemLog`, `storage`, `net`, `security`) — plus the free `mongod.setParameter` object → `setParameter`; `storageEngine` / `redactClientLogData` are Percona |
| `auth` | **the** access control: bootstrap writes `authorization: disabled` → start → creates the admin user → writes `authorization: enabled` → restarts. `security.authorization` is derived from it (a replica set forces it on) |
| `tls` | `net.tls` in `mongod.conf` — a mode other than `disabled` requires `certificateKeyFile` |
| `firewall` | `ufw allow from <cidr> to any port <port> proto tcp` per entry (at least one CIDR required) |
| `encryption` | **data-at-rest encryption** (Percona only): `security.enableEncryption` + `encryptionKeyFile` (keyfile), `security.kmip {…}` or `security.vault {…}` — the keyfile is created before the conf (`openssl rand -base64 32`, 0600, owned by `mongodb`) |
| `replicaSet` | `replication.replSetName` in `mongod.conf`, `security.keyFile` (implies authorization), the keyfile created, `rs.initiate({…})`, admin user via the localhost exception |
| `audit` | **audit log** (Percona): `auditLog { destination, format, path, filter }` — `destination: "file"` needs `path` |
| `profiling` | **slow-query profiler** (Percona): `operationProfiling { mode, slowOpThresholdMs, rateLimit }` |
| `ldap` | **LDAP authentication** (Percona): `security.ldap { servers, … }` + `authenticationMechanisms PLAIN` |
| `kerberos` | **Kerberos (GSSAPI)** (Percona): keytab protected, `KRB5_KTNAME` in `/etc/default/mongod` + `authenticationMechanisms GSSAPI` |
| `awsIam` | **AWS IAM** (Percona): `authenticationMechanisms MONGODB-AWS`, optional `stsHost` |
| `backup` | **archive backups on a systemd timer**: `mdb-backup.service` + `mdb-backup.timer` (`OnCalendar` from `schedule` + `time`), `mongodump --archive` into `directory`, retention to `keep` archives; `username`/`password`/`authDb` = the dedicated backup user used when auth is enabled; `destination` = **ships each archive off the server** after the dump — `sftp` or `s3` |
| `state` | where the **DuckDB journal** lives — empty = `$XDG_STATE_HOME/mdb/mdb.duckdb` (`MDB_STATE` also sets it); pin it to a shared path (`/var/lib/mdb/mdb.duckdb`) so root's timer and your user read the same history |

`install.edition` picks the product and its repository: `mongodb` → the MongoDB APT repo (`mongodb-org`),
`percona` → `percona-release enable psmdb-80` / `psmdb-83` and the `percona-server-mongodb*` packages.
`install.version` picks the series — `8.0` or `8.3`, the only two mdb ships (see
[Versions and editions](#versions-and-editions)). `mdb uninstall` follows the edition: it purges
`mongodb-org*`, or `percona-server-mongodb*` and disables the Percona repository.

### Replica set

A replica set is configured with a name, the shared keyfile and the member list:

```jsonc
{
  "replicaSet": {
    "name": "rs0",
    "keyFile": "/etc/mongodb/keyfile",
    "members": ["mongo1.example.net:27017", "mongo2.example.net:27017", "mongo3.example.net:27017"]
  }
}
```

```bash
mdb config set replicaSet.name rs0
mdb config set replicaSet.keyFile /etc/mongodb/keyfile
mdb config set replicaSet.members "mongo1.example.net:27017,mongo2.example.net:27017,mongo3.example.net:27017"
```

`members` left empty → the set is this host alone: `mongod.bindIp` (or `127.0.0.1`) + `mongod.port`.

### Generating the keyfile — `mdb keyfile`

`mdb install` generates the keyfile for you, but it can also be done on its own — before the install, or to
prepare the file to copy to the other members:

```bash
mdb config set replicaSet.keyFile /etc/mongodb/keyfile

mdb keyfile generate                 # 756 random bytes → base64, /etc/mongodb/keyfile, chmod 400, chown mongodb
mdb keyfile generate --dry-run       # show the command, write nothing
mdb keyfile generate --path ./key    # local path — no sudo needed when the directory is writable
mdb keyfile generate --force         # overwrite (breaks the members that still use the old key)
mdb keyfile show                     # /etc/mongodb/keyfile — 1008 bytes, mode 0400
```

- The content is generated **in process** (`crypto.getRandomValues(756)` → base64, 1008 chars — the same shape
  as `openssl rand -base64 756`), no `openssl` needed.
- Target path: `--path`, else `replicaSet.keyFile` from the config. A missing path is an error with the hint
  to run `mdb config set replicaSet.keyFile …`.
- Writable directory → the file is written directly (mode 0400). Otherwise → `sudo install -d -o mongodb -g mongodb -m 700 <dir>`,
  write, `chmod 400`, `chown mongodb:mongodb`.
- **Refuses an existing file** unless `--force` (`KEYFILE_EXISTS`): every member must share the same keyfile —
  overwrite it only if you rotate the whole set.
- `mdb keyfile` / `mdb keyfile show` report the state without printing the secret.

### TLS certificates — `mdb tls generate`

`tls.mode` needs a `certificateKeyFile` and a `caFile`. `mdb tls generate` makes them — a local CA, a server
certificate with the right `subjectAltName`, and optionally a client certificate. **No flag needed**: everything
comes from the config.

```bash
mdb tls generate                       # ~/tls.dir (default /etc/ssl/mongodb), hosts from mongod.bindIp, CN = hostname
mdb tls generate --dry-run             # the openssl commands, write nothing
```

It writes:

| File | What it is |
| --- | --- |
| `ca.crt` / `ca.key` | the local CA (4096-bit) |
| `server.crt` / `server.key` | the server certificate + its key |
| `server.pem` | **cert + key concatenated** → `tls.certificateKeyFile` |
| `client.crt` / `client.key` / `client.pem` | with `--client` (x.509, feature 07) |

Then it fills the config: `tls.certificateKeyFile = <dir>/server.pem`, `tls.caFile = <dir>/ca.crt` and, when
`tls.mode` was `disabled`, `tls.mode = requireTLS` (`--no-apply` leaves the config alone).

The hosts of the `subjectAltName` are derived: `mongod.bindIp` (`0.0.0.0` / `::` skipped), the `replicaSet`
members' hosts, the hostname, `127.0.0.1` and `localhost` — an IP literal goes in as `IP:`, a name as `DNS:`.
CN is the hostname. Files are `0600` (keys, `server.pem`) or `0644` (certificates); the directory is written
directly when this user may, otherwise through `sudo` (owned by `mongodb:mongodb`). An existing `server.pem` is
refused unless `--force`.

**Advanced form** — every derivation can be overridden:

```bash
mdb tls generate --dir /srv/tls --host mongo1.example.net,10.0.0.9 --cn mongo1.example.net --days 365 --client
```

**Automatic** — `tls.generate = "auto"` puts the same generation in the install plan (a `tls-certificates` step
right before `/etc/mongod.conf`, idempotent: an existing `server.pem` is kept) and `mongod.conf` points at
`<tls.dir>/server.pem` and `<tls.dir>/ca.crt` without setting them by hand:

```jsonc
{ "tls": { "mode": "requireTLS", "generate": "auto" } }
```

`tls.generate = "auto"` with `tls.mode = "disabled"` is refused (`TLS_MODE_REQUIRED`).

### After the `config set` — what to run

On **each of the three servers**, the same `replicaSet` block (same `name`, same `members`, and the same
`keyFile` content — `mdb` generates it on the first host, copy it or generate it identically):

```bash
# on mongo1, mongo2, mongo3 — the members must be reachable from each other
mdb config set mongod.bindIp "0.0.0.0"          # or the server's own IP — 127.0.0.1 is not reachable from the others
mdb config set replicaSet.name rs0
mdb config set replicaSet.keyFile /etc/mongodb/keyfile
mdb config set replicaSet.members "mongo1.example.net:27017,mongo2.example.net:27017,mongo3.example.net:27017"

mdb install --dry-run     # preview the plan
mdb install               # keyfile → conf → start → rs.initiate → first user → backup user
```

Run `mdb install` on **mongo1 first**: it creates the keyfile, initiates the set and creates the admin user.
Then run it on mongo2 and mongo3 — `rs.initiate` is skipped (the set is already initiated) and the user
creation is tolerated (`already exists` / not primary: the user is replicated from the primary). Finally:

```bash
mdb status                                   # unit + mongosh ping + connection string
mongosh --host mongo1.example.net --port 27017 -u mdb_admin -p --authenticationDatabase admin --eval 'rs.status()'
```

The `keyFile` has to be identical everywhere: copy it (`scp mongo1:/etc/mongodb/keyfile …`) or let `mdb install`
generate it on each host before the first `rs.initiate` — it is only generated when missing (`test -f … ||`).

What `mdb install` does for a replica set — in this order:

1. **keyfile** — `install -d -o mongodb -m 700` the directory, `openssl rand -base64 756 > <keyFile>`
   (only if missing — every member must share the same key), `chmod 400`, `chown mongodb:mongodb`
2. **`/etc/mongod.conf`** — `security.authorization: enabled`, `security.keyFile: <keyFile>`,
   `replication.replSetName: rs0`
3. start `mongod`
4. **`rs.initiate({ _id: "rs0", members: [{ _id: 0, host: … }, …] })`** from this host — idempotent
   (an already-initiated set is left alone), then waits for this node to become PRIMARY (up to 30 s)
5. **first user** via the **localhost exception** (`mongosh`, no credentials — `auth.username`, e.g. `mdb_admin`)
6. the dedicated backup user (if `backup.username`), **authenticated as the admin** — the localhost exception
   closes as soon as the first user exists

```
 6. Create the replica set keyfile (/etc/mongodb/keyfile)
 7. Write /etc/mongod.conf from the mdb config
 8. Enable and start the mongod service
 9. Initiate the replica set 'rs0' (…) and wait for PRIMARY
10. Create the admin user 'mdb_admin' via the localhost exception (db admin)
11. Create the backup user 'mdb_backup' (roles backup + restore, db admin)
```

> **`security.keyFile` implies `security.authorization`.** A replica set therefore always runs with access
> control — even if `auth.enabled = false`, `mdb` creates the admin user (they are needed to keep the
> server usable once the localhost exception closes). The first user has to live in the `admin` database, so
> `auth.db` must stay `"admin"` (otherwise `REPLICA_AUTH_DB`). There is no `authorization: disabled` bootstrap
> for a replica set: the conf is written with authorization enabled from the start.

To add a member later, copy the same `keyFile` to the new server, install it with the same `replicaSet.name`,
then `mdb rs add <host:port>` from the primary — see below.

### Replica set operations — `mdb rs`

`rs.initiate` only works on a set that is not initiated yet; everything after the bootstrap goes through
`mongosh` with the admin credentials. `mdb rs` wraps the four commands:

```bash
mdb rs status                                  # set, members, PRIMARY / SECONDARY
mdb rs add mongo4.example.net:27017            # rs.add("mongo4.example.net:27017")
mdb rs add mongo4.example.net:27017 --force    # rs.reconfig(…, {force: true}) — a node that already holds data
mdb rs remove mongo2.example.net:27017         # rs.remove(…) — refuses the last member (RS_LAST_MEMBER)
mdb rs stepdown --seconds 60                   # rs.stepDown(60) — before an upgrade
```

- A config without `replicaSet.name` → `RS_NOT_CONFIGURED`; the member argument is validated like
  `replicaSet.members` (`RS_MEMBER_INVALID`).
- Credentials: `auth.username` / `auth.password` (or `$MDB_ADMIN_PASSWORD` when the config keeps the password
  empty) — a replica set always runs with authorization. `--password` hands the configured password to the
  command line instead of `$MDB_ADMIN_PASSWORD`.
- `--host` / `--port` target another member (default: this host — run the commands on the **primary**).
- `mdb rs` alone is `mdb rs status`.

### Server parameters — `mongod.setParameter`

Anything MongoDB accepts under `setParameter` in `mongod.conf`, without a dedicated key per parameter:

```jsonc
{
  "mongod": {
    "setParameter": {
      "diagnosticDataCollectionEnableSystemMetricsDisks": false,
      "storage.oplogSizeMB": 10240,
      "logComponentVerbosity": { "verbosity": 1 }
    }
  }
}
```

```bash
mdb config set mongod.setParameter.storage.oplogSizeMB 10240
mdb config set mongod.setParameter.diagnosticDataCollectionEnableSystemMetricsDisks false
mdb config get mongod.setParameter.storage.oplogSizeMB       # 10240
```

- Everything after `mongod.setParameter.` is the **parameter name** (dots included) — it lands as one flat JSON
  key: `"storage.oplogSizeMB": 10240`.
- CLI values are coerced: `true`/`false` → boolean, `2048` → number, `{"a":1}` → object, anything else →
  string. Name must match `[A-Za-z][A-Za-z0-9._]*`; the value must be a boolean, a finite number, a string or
  a nested table (an array, `null` or a Date is refused).
- Rendered under `setParameter:` in `/etc/mongod.conf`, merged with what the auth features write
  (`authenticationMechanisms`, `awsStsHost`, `initialSyncMethod`). A key one of them already owns →
  `SETPARAMETER_CONFLICT` instead of a silent overwrite.
- No semantic validation: a wrong parameter name is rejected by `mongod` at startup, not by `mdb`.

### Percona features — one section per capability

Everything the [Percona comparison](https://docs.percona.com/percona-server-for-mongodb/8.0/comparison.html) gives
Percona Server for MongoDB over MongoDB Community Edition. **All of it needs
`install.edition = "percona"`** — enabling a feature on the `mongodb` edition fails with `PSMDB_EDITION`.
Each capability has its own section; the old `psmdb` section is still read and mapped.

```jsonc
{
  "mongod": {
    "storageEngine": "wiredTiger",    // wiredTiger | inMemory (Percona Memory Engine)
    "inMemorySizeGB": 0,              // inMemory only (0 = default: 50 % RAM − 1 GB)
    "redactClientLogData": false      // log redaction — security.redactClientLogData
  },
  "replicaSet": { "initialSyncMethod": "logical" },   // logical | fileCopyBased (FCBIS)

  "audit": {                          // audit log — destination "" = off
    "destination": "",                // "" | console | file | syslog
    "format": "JSON",                 // JSON | BSON
    "path": "",                       // required with destination = "file"
    "filter": ""                      // JSON query, e.g. '{"users.user":"tim"}'
  },

  "profiling": {                      // slow queries — mode "off" = off
    "mode": "off",                    // off | slowOp | all
    "slowOpThresholdMs": 100,
    "rateLimit": 0                    // 0..1000 — sample fast queries (needs mode = "all")
  },

  "ldap": {                           // LDAP auth — servers "" = off
    "servers": "",                    // "ldap.example.com:389" → authenticationMechanisms PLAIN
    "transportSecurity": "none",      // none | tls
    "queryUser": "",
    "queryPassword": "",
    "userToDNMapping": "",            // JSON array [{match, substitution}]
    "authzQueryTemplate": ""          // set → LDAP authorization too (authz.queryTemplate)
  },

  "kerberos": { "keytab": "" },       // → KRB5_KTNAME in /etc/default/mongod, authenticationMechanisms GSSAPI
  "awsIam": { "enabled": false, "stsHost": "" }   // authenticationMechanisms MONGODB-AWS
}
```

```bash
mdb config set audit.destination file
mdb config set audit.path /var/log/mongodb/audit.json
mdb config set profiling.mode all
mdb config set profiling.rateLimit 100
mdb config set ldap.servers ldap.example.com
mdb config set ldap.transportSecurity tls
mdb config set kerberos.keytab /etc/mongodb.keytab
mdb config set awsIam.enabled true
mdb config set mongod.storageEngine inMemory
mdb config set replicaSet.initialSyncMethod fileCopyBased
```

| Feature | Section | Written into `/etc/mongod.conf` | Extra install step |
| --- | --- | --- | --- |
| Percona Memory Engine | `mongod.storageEngine` | `storage.engine: inMemory` + `storage.inMemory.engineConfig.inMemorySizeGB` | — |
| Log redaction | `mongod.redactClientLogData` | `security.redactClientLogData: true` | — |
| Auditing | `audit` | `auditLog: {destination, format, path, filter}` | audit dir owned by `mongodb` (0750) |
| Slow-query profiler | `profiling` | `operationProfiling: {mode, slowOpThresholdMs, rateLimit}` | — |
| LDAP | `ldap` | `security.ldap: {servers, transportSecurity, queryUser, queryPassword, userToDNMapping, authz.queryTemplate}` | `authenticationMechanisms: PLAIN` |
| Kerberos | `kerberos` | — | keytab `chown mongodb` `chmod 600`, `KRB5_KTNAME` in `/etc/default/mongod` → `GSSAPI` |
| AWS IAM | `awsIam` | — | `authenticationMechanisms: MONGODB-AWS`, optional `awsStsHost` |
| File copy based initial sync (FCBIS) | `replicaSet.initialSyncMethod` | `setParameter.initialSyncMethod: fileCopyBased` | — |

The `setParameter.authenticationMechanisms` is composed from the enabled auth features
(`PLAIN,GSSAPI,MONGODB-AWS`). Validation: `audit.destination = "file"` needs `audit.path`; BSON cannot carry a
filter; `profiling.rateLimit > 0` needs `profiling.mode = "all"` (slow queries are not sampled).

**Hot backup** — `backup.hot = true` replaces `mongodump` by Percona's `createBackup` (physical backup of the
running server, tar archive `mdb-….tar` in `backup.directory`). PSMDB only; the backup directory is created owned
by `mongodb` (0750) since `mongod` writes the archive. `mdb backup list` / retention / `history` handle `.tar`
like the `.archive.gz` files.

```bash
mdb config set backup.hot true
mdb backup                     # mongosh → db.adminCommand({createBackup: 1, archive: "/var/backups/mdb/mdb-….tar"})
```

**FCBIS** — `replicaSet.initialSyncMethod = "fileCopyBased"` makes a new replica set member receive its data by
copying files instead of the logical initial sync (faster on large volumes). Needs WiredTiger on both sides;
`logical` is the default and writes nothing.

**FIPS** — `tls.fipsMode = true` adds `net.tls.FIPSMode: true` (the OpenSSL FIPS module handles TLS). It needs
TLS on (`tls.mode` ≠ `disabled`, `FIPS_TLS_REQUIRED` otherwise) and the `percona` edition (`PSMDB_EDITION`).

Not available in PSMDB: SNMP monitoring (Enterprise only).

### Encryption at rest (Percona)

MongoDB Community Edition has no data-at-rest encryption — `encryption.enabled` on the `mongodb` edition is
refused (`ENCRYPTION_EDITION`). On `percona`, three key managers:

```jsonc
// local keyfile — the simplest
{ "encryption": { "enabled": true, "type": "keyfile", "keyFile": "/etc/mongod-keyfile" } }

// KMIP
{
  "encryption": {
    "enabled": true,
    "type": "kmip",
    "kmipServerName": "kmip.example.com",
    "kmipPort": 5696,
    "kmipServerCAFile": "/etc/ssl/kmip-ca.pem",
    "kmipClientCertificateFile": "/etc/ssl/kmip-client.pem"
  }
}

// HashiCorp Vault (KV v2)
{
  "encryption": {
    "enabled": true,
    "type": "vault",
    "vaultServerName": "127.0.0.1",
    "vaultPort": 8200,
    "vaultTokenFile": "/etc/vault-token",
    "vaultSecret": "secret/data/mongodb"
  }
}
```

They render to `security.enableEncryption: true` plus `encryptionKeyFile`, `kmip {…}` or `vault {…}` in
`/etc/mongod.conf`. The keyfile is generated by `mdb install` (`openssl rand -base64 32`, `chmod 600`, owned
by `mongodb`) before the conf is written — **only when it is absent** (`test -s <keyFile> ||`), so a re-install
keeps the key that already encrypts your data. Percona cannot encrypt existing data — enable encryption on a
new data directory.

#### Generating the encryption key — `mdb encryption`

`mdb install` creates the key for you, but it can also be done on its own (same idea as `mdb keyfile`):

```bash
mdb config set install.edition percona
mdb config set encryption.enabled true
mdb config set encryption.keyFile /etc/mongod-keyfile   # the default
mdb encryption generate                # 32 random bytes → base64, chmod 600, chown mongodb — /etc/mongod-keyfile
mdb encryption generate --dry-run      # print the command, write nothing
mdb encryption generate --path ./enc.key   # local path — no sudo needed when the directory is writable
mdb encryption generate --force        # overwrite (the data encrypted with the old key becomes unreadable)
mdb encryption show                    # /etc/mongod-keyfile — 44 bytes, mode 0600
mdb encryption                         # the same state, one line
```

- The key is **32 random bytes → 44 base64 chars** (`openssl rand -base64 32` shape), written `0600` and owned
  by `mongodb:mongodb` — the shape Percona expects in `encryptionKeyFile`.
- **Refuses an existing file** unless `--force` (`ENCRYPTION_KEY_EXISTS`): a new key makes the data encrypted
  with the old one unreadable — keep a copy of the key off the server.
- `install.edition = "mongodb"` → `ENCRYPTION_EDITION`; `encryption.type` ≠ `keyfile` or `encryption.enabled =
  false` → a note (the key file is for `type: "keyfile"` only).
- Unlike the replica set keyfile, the encryption key is **local to one server**: never share it between hosts.

The config is the single source of truth: `mdb install` renders `/etc/mongod.conf` from it (a heredoc),
so the same file describes the server you get and the server it stays.

## Deploying to several servers — `mdb deploy` (ssh)

One config here, deployed to N hosts over ssh: the JSON config is copied, the replica set keyfile is shared, and
`mdb install` runs remotely on each server.

```jsonc
{
  "deploy": {
    "hosts": ["root@mongo1.example.net:22", "root@mongo2.example.net", "root@mongo3.example.net"],
    "user": "",                 // default ssh user when a host is written without one
    "port": 22,                 // default ssh port when a host has no :port
    "identityFile": "",         // ssh -i <key>
    "keyFile": "",              // local keyfile pushed to the hosts — empty = $XDG_STATE_HOME/mdb/keyfile
    "remoteConfig": "/etc/mdb/config.json",   // where the config lands on each server
    "remoteCommand": "mdb install",           // what runs remotely (prefixed with sudo)
    "parallel": false,          // run the hosts concurrently
    "bootstrap": true,          // install bun + the mdb package on a host where mdb is missing
    "package": "@anteros/mdb"   // npm package the bootstrap installs — or a local .tgz tarball (see below)
  }
}
```

```bash
mdb config set deploy.hosts "root@mongo1.example.net:22,root@mongo2.example.net,root@mongo3.example.net"
mdb config set deploy.identityFile /root/.ssh/mongo_ed25519
mdb deploy --dry-run            # print the ssh/scp commands, run nothing
mdb deploy                      # ask, then upload + install on every host
mdb deploy --host mongo2.example.net    # one host only
mdb deploy --yes --parallel     # no prompt, hosts in parallel (not for a replica set bootstrap)
```

What runs per host, in order:

| Step | Command |
| --- | --- |
| bootstrap | `ssh …` — a no-op when `command -v mdb` hits; otherwise install `bun` (official script, `BUN_INSTALL=/usr/local` → `/usr/local/bin/bun`, `apt-get install curl unzip` only when missing) then `BUN_INSTALL=/usr/local bun add -g <deploy.package>` → `/usr/local/bin/mdb` |
| config | `scp -P <port> [-i key] <local.json> <user@host>:/tmp/mdb-config.json` then `ssh … 'sudo install -d -m 755 /etc/mdb && sudo install -m 644 /tmp/mdb-config.json /etc/mdb/config.json'` |
| keyfile (replica set) | `scp` the shared keyfile → `sudo install -d -o mongodb -g mongodb -m 700 <dir> && sudo install -o mongodb -g mongodb -m 400 /tmp/mdb-keyfile <replicaSet.keyFile>` |
| install | `ssh … 'sudo mdb install --config /etc/mdb/config.json'` |

- **Bootstrap — the remote needs `bun` and `mdb`.** `deploy.bootstrap` (default `true`) prepares the host
  before anything else: if `mdb` is not on its PATH it installs bun system-wide under `/usr/local` — the
  official script `curl -fsSL https://bun.sh/install | bash` with `BUN_INSTALL=/usr/local` (that directory is
  in sudo's `secure_path`, so `sudo mdb` finds it) — then `bun add -g @anteros/mdb` (or the pinned
  `deploy.package = "@anteros/mdb@0.0.1"`). Already-installed hosts are left untouched.
  `mdb deploy --no-bootstrap` or `deploy.bootstrap = false` skips the step — then the host must already have
  `mdb` (`bun add -g @anteros/mdb`), or `remoteCommand = "bunx @anteros/mdb install"`.
- **`@anteros/mdb` not on npm yet?** set `deploy.package` to a local tarball: `bun pm pack` in
  `packages/mdb` (→ `anteros-mdb-0.0.1.tgz`), then
  `mdb config set deploy.package /abs/path/anteros-mdb-0.0.1.tgz`. The deploy adds a `scp` step (tarball →
  `/tmp/mdb-package.tgz`) and the bootstrap runs `bun add -g /tmp/mdb-package.tgz` instead of the npm install.
- **The keyfile is generated once** locally (`mdb keyfile generate` — `deploy.keyFile`, default
  `$XDG_STATE_HOME/mdb/keyfile`) and pushed identical to every host — that is what makes a replica set work.
- ssh must reach every host without a prompt (ssh-agent or `identityFile`). `sudo` runs without password on the remote.
- `hosts` entries: `[user@]host[:port]`, IPv6 `[::1]:22` accepted; `deploy.user` / `deploy.port` fill the gaps.
- A failed host stops at its failed step, the others still run; the command exits 1 if any failed.
- **Replica set**: deploy sequentially (default) — the first host runs `rs.initiate` + creates the admin, the
  others tolerate the already-replicated users. `--parallel` prints a warning in that case.

## Archive backups

`backup` schedules a `mongodump --archive` (gzipped by default) with a **retention** — the run keeps the newest
`keep` archives and deletes the older ones.

```bash
mdb config set backup.enabled true
mdb config set backup.schedule weekly:sun      # every Sunday
mdb config set backup.schedule monthly:last    # the last day of the month
mdb config set backup.time 03:00               # time of day (HH:MM)
mdb config set backup.keep 5                   # keep the 5 newest archives
mdb backup install                             # write the systemd timer and enable it
mdb backup                                     # one archive now (+ retention) — same as `mdb backup run`
mdb backup run                                 # one archive now (+ retention)
mdb backup list                                # what is in the directory
mdb backup restore mdb-2026-12-24_03-00-00.archive.gz   # restore an archive (mongorestore --drop)
mdb backup uninstall                           # stop the timer (archives are kept)
```

### Schedules

| `backup.schedule` | When | `OnCalendar` |
| --- | --- | --- |
| `daily` | every day at `time` | `*-*-* 03:00:00` |
| `weekly:sun` (also `weekly:sunday`, `sun`) | every Sunday at `time` | `Sun *-*-* 03:00:00` |
| `weekly:mon` … `weekly:sat` | that weekday | `Mon *-*-* 03:00:00` |
| `monthly:first` | the 1st of the month | `*-*-01 03:00:00` |
| `monthly:last` | the last day of the month | `*-*-~01 03:00:00` |

The schedule becomes a systemd timer (`mdb-backup.timer`, `Persistent=true` — a missed run is caught up after a reboot):

```ini
[Unit]
Description=mdb — MongoDB archive backup (every Sunday at 03:00)

[Timer]
OnCalendar=Sun *-*-* 03:00:00
Persistent=true
Unit=mdb-backup.service

[Install]
WantedBy=timers.target
```

`mdb install` adds those steps itself when `backup.enabled = true` (directory, both units, `systemctl enable --now
mdb-backup.timer`); `mdb backup install` does the same on an existing install. The service runs `mdb backup run`
(one `mongodump` per firing).

### One archive, one file, retention

Every run writes one file in `directory`:

```
/var/backups/mdb/mdb-2026-12-24_03-00-00.archive.gz
```

The name is time-sortable, so "the newest N" is "the N last names". After a **successful** dump, the archives past
`keep` are deleted (`selectExpiredArchives`); a failed dump writes nothing and deletes nothing. Files that are not
named `mdb-*.archive(.gz)` are never touched.

```bash
$ mdb backup run
✓ archive /var/backups/mdb/mdb-2026-12-24_03-00-00.archive.gz (2.4 MB)
  removed 1 old archive(s): mdb-2026-12-17_03-00-00.archive.gz
  5 archive(s) kept (backup.keep = 5)
```

```bash
$ mdb backup list
/var/backups/mdb — 5 archive(s), keep = 5
  mdb-2026-12-24_03-00-00.archive.gz  2.4 MB  2026-12-24T03:00:01.000Z
  …
```

### Authentication and the timer

With `auth.enabled`, the dump / restore connects as a **dedicated backup user** you name in the config:

```jsonc
{
  "auth": { "enabled": true, "username": "mdb_admin", "password": "…" },
  "backup": {
    "username": "mdb_backup",   // dedicated user — roles `backup` + `restore`
    "password": "…",            // empty → $MDB_BACKUP_PASSWORD
    "authDb": ""                // authSource — empty = auth.db ("admin")
  }
}
```

`backup.username` empty → it falls back to the admin account (`auth.username`). When a dedicated user is set,
`mdb install` creates it during the auth bootstrap — while `authorization` is still disabled — via `mongosh`:

```js
db.getSiblingDB("admin").createUser({
  user: "mdb_backup", pwd: "…",
  roles: [{role: "backup", db: "admin"}, {role: "restore", db: "admin"}]
})
```

Those two built-in roles are exactly what `mongodump` and `mongorestore` need — no admin rights for the job.

The password does not have to sit in the config file. Where it is read from, in order:

| # | Source | Notes |
| --- | --- | --- |
| 1 | `backup.password` | written in plain text in the config |
| 2 | `MDB_BACKUP_PASSWORD` in the environment | the unit loads `/etc/mdb/backup.env` (`EnvironmentFile=-`) |
| 3 | **OS secret store** — `Bun.secrets`, service `mdb` | the macOS Keychain, libsecret on Linux, the Windows Credential Manager |
| 4 | `auth.password` then `MDB_ADMIN_PASSWORD` | only when the backup runs as the admin account (`backup.username` empty) |

### Backing up a remote server — `host` / `port`

By default the dump/restore targets **this** server (`mongod.bindIp`, or `127.0.0.1` when it binds `0.0.0.0`) on
`mongod.port`. To back up (or restore into) another server, set `backup.host` and `backup.port`:

```jsonc
{
  "backup": {
    "host": "db.example.com",   // or an IP, IPv6 accepted (2001:db8::10)
    "port": 27018,              // 0 = keep mongod.port
    "username": "mdb_backup",   // an external target always authenticates
    "password": "",
    "authDb": "admin"
  }
}
```

```bash
mdb config set backup.host db.example.com
mdb config set backup.port 27018
mdb config set backup.username mdb_backup
mdb secret set backup.password '…'      # or MDB_BACKUP_PASSWORD / backup.env for the timer
mdb backup                               # mongodump --uri=mongodb://mdb_backup:…@db.example.com:27018/?authSource=admin
```

- `host` set → the target is that server, **credentials are required** (even if this host's `auth.enabled` is
  false — it only describes the local server). No `backup.username` and no `auth.username` → `BACKUP_NO_USERNAME`.
- `port` alone (host empty) → this host on that port.
- `host` only → that server on `mongod.port`.
- A hostname, IPv4, or IPv6 literal; an IPv6 literal is bracketed in the URI (`@[2001:db8::10]:27017`).
- `mdb backup restore` honours the same host/port — you restore a local archive into the remote server.
- The timer runs as root, so on the server keep the password in `/etc/mdb/backup.env` (`MDB_BACKUP_PASSWORD=`).

### The OS secret store — `mdb secret` (Bun.secrets)

`Bun.secrets` keeps the password out of the config file and out of `ps`:

```bash
mdb secret set backup.password        # stores it under service `mdb` (Keychain / libsecret)
mdb secret get backup.password        # « stored (13 chars, masked) »
mdb secret list                       # backup.password  stored · auth.password  — · destination.password  — · destination.secretAccessKey  —
mdb secret delete backup.password
```

`mdb backup` and `mdb backup restore` pick it up automatically when `backup.password` is empty and
`MDB_BACKUP_PASSWORD` is not set. With no `backup.username`, the lookup tries `auth.password` first, then
`backup.password`.

```bash
mdb secret set backup.password 'S3cr3t'
mdb backup                               # authenticates as mdb_backup / S3cr3t from the store
```

> ⚠ **The timer runs as root.** The systemd unit has no login keyring, so a password that lives only in
> your user's keychain is invisible to it (`mdb backup install` warns about this). On a server, keep
> `/etc/mdb/backup.env` as the source for the timer:

```bash
# /etc/mdb/backup.env  (chmod 600, root only)
MDB_BACKUP_PASSWORD=…
```

The keychain path is the convenient one for `mdb backup` typed by hand on a workstation; `backup.env` (or
`backup.password`) is the one for the unattended timer. Set `MDB_BACKUP_PASSWORD` in the env to override
the store for a single run.

`mongodump` / `mongorestore` come with the MongoDB packages; for Percona they are in the
`percona-server-mongodb-tools` package included by the install.

### Shipping archives off the server — `backup.destination` (SFTP / S3)

`backup.destination` is an **array of destinations**: every entry receives the archive after a successful dump
— **SFTP** or **S3** (any S3-compatible store: AWS S3, MinIO, Ceph RGW, Cloudflare R2, Wasabi…). Put two
entries and the archive goes to both (the local copy plus an off-site SFTP, or SFTP + S3). `mdb backup` sends
**before** the retention runs: a failed transfer fails the run and never deletes an old local archive.

```jsonc
"backup": {
  "enabled": true,
  "destination": [
    {
      "type": "sftp",
      "host": "backup.example.net",
      "port": 22,
      "user": "mdb",
      "identityFile": "/root/.ssh/backup_ed25519",  // or password (sshpass -e), or ssh-agent
      "directory": "/srv/backups/mdb"
    },
    {
      "type": "s3",
      "bucket": "my-mongo-backups",
      "region": "eu-west-3",
      "accessKeyId": "AKIA…",
      "secretAccessKey": "",                        // → MDB_S3_SECRET_ACCESS_KEY
      "prefix": "mdb/"
    }
  ]
}
```

```jsonc
// S3-compatible (MinIO, Ceph, R2…) — endpoint + path-style URLs
{ "type": "s3", "bucket": "mongo-backups", "endpoint": "http://127.0.0.1:9000",
  "accessKeyId": "minioadmin", "secretAccessKey": "", "forcePathStyle": true }
```

```bash
mdb config set backup.destination.0.type sftp
mdb config set backup.destination.0.host backup.example.net
mdb config set backup.destination.0.user mdb
mdb config set backup.destination.0.directory /srv/backups/mdb
mdb config set backup.destination.0.identityFile /root/.ssh/backup_ed25519

mdb config set backup.destination.1.type s3
mdb config set backup.destination.1.bucket my-mongo-backups
mdb config set backup.destination.1.region eu-west-3
mdb config set backup.destination.1.accessKeyId AKIA…

mdb config get backup.destination               # the whole array
mdb config set backup.destination '[]'          # clear them — local archives only
mdb config set backup.destination '[{"type":"s3","bucket":"b1","accessKeyId":"AKIA"}]'   # the whole array as JSON

mdb backup                         # dump → send to every destination → retention
# ✓ archive /var/backups/mdb/mdb-2026-12-24_03-00-00.archive.gz (2.4 MB)
#   sent → sftp://mdb@backup.example.net:22/srv/backups/mdb/mdb-2026-12-24_03-00-00.archive.gz, s3://my-mongo-backups/mdb/mdb-2026-12-24_03-00-00.archive.gz

mdb backup send --latest                       # an existing archive, by hand
mdb backup send mdb-….archive.gz --dry-run     # print the destinations, send nothing
```

The path is indexed: `backup.destination.<index>.<field>` (0, 1, 2… in order — an index may be appended but
not skipped; `mdb config get backup.destination.1.bucket`). One element:

| Field | Default | What it does |
| --- | --- | --- |
| `type` | `"sftp"` | `sftp` \| `s3` |
| `host` / `port` / `user` / `directory` | `""` / `22` / `""` / `""` | SFTP server, port, user, absolute remote directory |
| `identityFile` / `password` | `""` | SFTP: ssh key (`-i`), else a password via `sshpass -e` (`SSHPASS`, never on the command line; `MDB_DESTINATION_PASSWORD`) |
| `bucket` / `region` | `""` / `"us-east-1"` | S3 bucket and signing region (SigV4) |
| `endpoint` / `forcePathStyle` | `""` / `false` | S3-compatible endpoint (MinIO, Ceph, R2…) and path-style URLs |
| `accessKeyId` / `secretAccessKey` | `""` | S3 key id and secret (empty → `MDB_S3_SECRET_ACCESS_KEY`) |
| `prefix` | `"mdb/"` | S3 object key prefix |

- **`sftp`** — `sftp -b - -P <port> [-i <key>] <user>@<host>` with a batch on stdin: `-mkdir "<directory>"`
  then `put "<local>" "<remote>"`.
- **`s3`** — a signed **`PUT`** (AWS Signature V4, computed in `lib/destination.ts` — no aws CLI, no SDK), the
  file streamed as the body.
- **Secrets** — `backup.destination.<i>.password` / `backup.destination.<i>.secretAccessKey`, else
  `MDB_DESTINATION_PASSWORD` / `MDB_S3_SECRET_ACCESS_KEY`, else the OS secret store
  (`mdb secret set destination.password`, `mdb secret set destination.secretAccessKey`). The systemd timer
  runs as root with no keyring: on a server put the values in `/etc/mdb/backup.env` (`mdb backup install`
  reminds you when a secret is missing).
- **Every destination is attempted** — a failure on one does not stop the others. If any failed the run is an
  `error` row (`send failed — [1] …`), the retention is skipped, the local archives stay, and `destination`
  records the ones that succeeded.
- **Journal** — `destination` holds the targets that received the archive (joined by `, `). `mdb backup
  history` shows the column.
- **Validation** — `mdb config validate` reports the missing fields of every destination, naming its index:
  `DESTINATION_HOST_REQUIRED`, `DESTINATION_USER_REQUIRED`, `DESTINATION_DIRECTORY_REQUIRED` (sftp),
  `DESTINATION_BUCKET_REQUIRED`, `DESTINATION_ACCESS_KEY_REQUIRED` (s3). A missing secret at run time is
  `DESTINATION_SECRET_REQUIRED`; a failed transfer is `DESTINATION_FAILED`.
- **Restore** reads the local `backup.directory` — to restore from the remote, pull the archive back first.

### Restoring an archive

```bash
mdb backup restore <archive> [--no-drop] [--ns-include <db.collection>]… [--ns-exclude <db.collection>]… [--dry-run] [--yes]
```

A bare file name is looked up in `backup.directory`; an absolute path is used as-is. The command asks for
confirmation (it writes to the database), `--yes` skips the prompt, `--dry-run` runs `mongorestore --dryRun`
(validates the archive, lists what would be restored, writes nothing).

| Option | Effect |
| --- | --- |
| *(default)* | `--drop` — each collection present in the archive is dropped, then restored from it |
| `--no-drop` | re-inserts the archive's documents into the existing collections, keeps what is already there |
| `--ns-include <db.collection>` | restore only that namespace (repeatable, `app.*` accepted) |
| `--ns-exclude <db.collection>` | skip that namespace (repeatable) |

`--gzip` is added automatically for a `.archive.gz`. With `auth.enabled`, `mongorestore` connects with the same
admin credentials as the backup (`authSource`, `MDB_ADMIN_PASSWORD` fallback). A failed restore exits non-zero
(`RESTORE_FAILED`) and is recorded in the journal with its error; a successful one adds a row to `restore_runs`
(shown under `restores` in `mdb backup history`).

```bash
$ mdb backup restore mdb-2026-12-24_03-00-00.archive.gz
Restore /var/backups/mdb/mdb-2026-12-24_03-00-00.archive.gz into 127.0.0.1:27017? Existing collections present in the archive will be DROPPED, then restored from the archive. [y/N] y
✓ restored /var/backups/mdb/mdb-2026-12-24_03-00-00.archive.gz
```

### Restoring a Percona hot backup — `.tar`

A hot backup (`backup.hot = true` → `createBackup`, Percona only) is a **tar of the data directory**, not a
`mongodump` archive: `mongorestore` cannot read it. `mdb backup restore` detects `.tar` and runs the Percona
restore procedure instead — file level:

```bash
mdb backup restore mdb-2026-12-24_03-00-00.tar --dry-run   # only runs `tar -tf` — checks the archive, nothing else
mdb backup restore mdb-2026-12-24_03-00-00.tar             # asks first, then:
```

| Step | Command |
| --- | --- |
| verify | `tar -tf <file> > /dev/null` — a bad archive fails before anything is touched |
| stop | `sudo systemctl stop <service>` |
| clean | `sudo find <dbpath> -mindepth 1 -delete` |
| extract | `sudo tar -xf <file> -C <dbpath>` |
| chown | `sudo chown -R mongodb:mongodb <dbpath>` |
| start | `sudo systemctl start <service>` |

If a step fails after the stop, the service is started again before the error is reported. `--no-drop`,
`--ns-include` and `--ns-exclude` do not apply to a `.tar` (it is the whole data directory) — they are refused
(`RESTORE_OPTION_UNSUPPORTED`). A hot restore is journaled in `restore_runs` like any other restore.

> Restoring a `.tar` into an existing replica set member: Percona recommends restoring into a **standalone**
> node and then adding it as the first member of a new replica set — a node restored with older data re-syncs
> from the other members anyway.

### Reading the log — `mdb logs`

```bash
mdb logs                        # sudo tail -n 200 /var/log/mongodb/mongod.log
mdb logs --lines 50             # the last 50 lines
mdb logs --follow               # -f, follow the file
mdb logs --journal              # journalctl -u mongod -n 200 --no-pager
mdb logs --journal --follow     # journalctl -f
```

The file is `mongod.logPath` from the config (default `/var/log/mongodb/mongod.log`), the unit is
`service.name`. `--follow` and `--journal` combine freely.

### Opening a shell — `mdb shell`

```bash
mdb shell                       # mongosh --host 127.0.0.1 --port 27017
mdb shell --eval "db.stats()"   # one-shot command
mdb shell --eval "db.adminCommand({listDatabases:1})"
```

With `auth.enabled` it adds `--username <auth.username> --authenticationDatabase <auth.db>` and lets **mongosh
prompt for the password** (the password is not put on the command line). `--password` passes the configured one
instead (`auth.password`, `MDB_ADMIN_PASSWORD` or the OS secret store — `mdb secret set auth.password`).
`--username` / `--auth-db` override the config values.

### Users — `mdb user`

`mdb install` creates the admin (`auth.username`) and the backup user. The rest of the accounts go through
`mdb user` — `createUser` / `getUsers` / `dropUser` / `grantRolesToUser` on `mongosh`:

```bash
mdb user add app_user --db appdb --role readWrite             # password generated, printed once
mdb user add app_user --db appdb --role readWrite --password '…'
mdb user add bi --db appdb --role read --role clusterMonitor@admin
mdb user list --db appdb
mdb user grant app_user --db appdb --role dbAdmin
mdb user drop app_user --db appdb --yes
```

- Roles: the built-in database roles (`read`, `readWrite`, `dbAdmin`, `dbOwner`, `clusterMonitor`,
  `userAdmin`, `root`, `backup`, `restore`, …) or a custom role as `role@database`. Names and roles are
  validated (`USER_NAME_INVALID`, `USER_ROLE_INVALID`) before they enter a script.
- Password: `--password`, else a random 24-char password printed **once** (it is not stored).
- `mdb user drop` refuses `auth.username` (`USER_ADMIN_PROTECTED`); the admin server credentials come from
  `auth.password` / the secret store / `$MDB_ADMIN_PASSWORD`.

### Pinging the server — `mdb status`

`mdb status` shows the unit (`systemctl status mongod --no-pager`) and then asks MongoDB directly:

```bash
$ mdb status
● mongod.service - MongoDB Database Server
   Active: active (running)

Connection: mongodb://127.0.0.1:27017
✓ MongoDB responded (ping)
```

The ping is `timeout 15 mongosh … --eval "db.getSiblingDB('admin').runCommand({ping: 1}).ok"` — a service can be
`active` while mongod is stuck or rejecting credentials. `✗ MongoDB does not respond — <reason>` and exit code 1
when it fails; `! ping not tested — …` (skipped) when no admin password is configured or `mongosh` is missing.
`--no-ping` keeps the service state only.

### Preflight — `mdb doctor`

```bash
$ mdb doctor
  ✓ Operating system — debian bookworm (amd64)
  ✓ systemd — systemd is PID 1
  ✓ apt-get — apt-get found
  ! sudo — sudo will ask for a password
  ✓ Port 27017 — port 27017 is free
  ✓ Disk space — 82.0 GiB free next to /var/lib/mongodb
  ! Data directory — /var/lib/mongodb does not exist yet — mdb install creates it
  ! mongosh — mongosh not found — mdb install installs it

doctor: 8 checks — 3 warning(s), no failure
```

Checks: the OS is a supported Debian/Ubuntu on amd64/arm64, systemd is PID 1, `apt-get` exists, `sudo -n` works
without a password, the `mongod.port` is free (**or** used by the running `service.name` unit — then ok), free
space next to `mongod.dbPath` (warning under 1 GiB), the data directory exists (warning — the install creates it),
`mongosh` is installed (warning — the install installs it). `fail` = a blocker; `warn` = worth knowing.
Exit code 1 when a check fails.

### The journal — DuckDB

Every run (success or failure) is appended to a **DuckDB** file through the node_neo client
([`@duckdb/node-api`](https://duckdb.org/docs/2.0/clients/node_neo/overview)):

```
$XDG_STATE_HOME/mdb/mdb.duckdb      # ~/.local/state/mdb/mdb.duckdb — or [state].path / MDB_STATE
```

```sql
CREATE TABLE backup_runs (
    id BIGINT, started_at TIMESTAMPTZ, finished_at TIMESTAMPTZ,
    status VARCHAR, archive VARCHAR, bytes BIGINT,
    duration_ms BIGINT, pruned INTEGER, error VARCHAR
);
```

The archive directory stays the source of truth for **what exists** (`mdb backup list`) — the journal is the
**history of what happened**: when, how long, how many bytes, how many old archives pruned, and the error message
for a failed dump.

```bash
$ mdb backup history
/root/.local/state/mdb/mdb.duckdb — 4 run(s): 3 ok, 1 failed, 51 B total
last success: 2026-12-24T00:48:04.715Z
last error:   2026-12-24T00:48:05.089Z — mongodump failed (exit 2)

  2026-12-24 00:48:04Z  FAIL     296 ms  mongodump failed (exit 2)
  2026-12-24 00:48:04Z  ok         9 ms  17 B  /var/backups/mdb/mdb-2026-12-24_00-48-04.archive.gz  (-1 pruned)
  2026-12-24 00:48:01Z  ok         9 ms  17 B  /var/backups/mdb/mdb-2026-12-24_00-48-01.archive.gz
```

`mdb backup history --limit 5` sets how many runs are printed. Because the timer runs as root, set
`[state] path = "/var/lib/mdb/mdb.duckdb"` (or `MDB_STATE`) if you want `mdb backup history` run as your user to
read the same journal. The journal is opened/closed per command and checkpointed (no `.wal` left behind);
a journal failure prints a warning but never fails a backup.

## Removing MongoDB — `mdb uninstall`

```bash
mdb uninstall --dry-run            # the plan, plus what is KEPT
mdb uninstall                      # asks for confirmation, removes packages + service + data + APT entry
mdb uninstall --purge              # also deletes the config, the keyfiles, the journal and the archives
mdb uninstall --yes --purge        # no question
```

By default the **data** goes (dbpath, `/var/log/mongodb`), the packages, the service and the APT entry — and the
rest stays on disk: `/etc/mdb` (config), the replica set / encryption keyfiles, the DuckDB journal, the backup
archives. `--dry-run` lists them:

```
Kept (pass --purge to delete them):
  keep  journal — /root/.local/state/mdb/mdb.duckdb
  keep  replica set keyfile — /etc/mongodb/keyfile
```

`--purge` adds `/etc/mdb`, the keyfiles, the journal (the file and its `.wal`), the backup directory and
`/etc/default/mongod` (+ the Kerberos keytab). On the `percona` edition the plan also stops and purges
`percona-telemetry-agent` (a mandatory dependency — `autoremove` follows) and removes the `percona-release`
package and its repository list.

## For a devops — validate, script, converge

### `mdb config validate` — the whole rule set, no sudo

The cross-field rules (`TLS_CERT_REQUIRED`, `PSMDB_EDITION`, `SETPARAMETER_CONFLICT`,
`LOG_ROTATE_APPEND_REQUIRED`, `REPLICA_AUTH_DB`, `FIREWALL_ALLOW_REQUIRED`…) normally surface when
`mongod.conf` is rendered. `validate` runs **all of them at once** on the config file — nothing executed, no
sudo, no mongosh:

```bash
mdb config validate
# ✗ tls.mode is 'requireTLS' but tls.certificateKeyFile is empty — …  [TLS_CERT_REQUIRED]
# ✗ firewall.enabled is true but firewall.allow is empty — …  [FIREWALL_ALLOW_REQUIRED]
# /…/config.json — 2 error(s)         (exit 1)

mdb config validate --json             # {valid, issues:[{code, message}]}
```

### `--json` — for CI, probes and scripts

`status`, `doctor`, `backup list`, `backup history`, `rs status`, `user list`, `config path` and
`config validate` print a machine-readable JSON with `--json` (exit codes stay the same):

```bash
mdb status --json | jq -r '.ping.state'                 # ok | fail | skipped
mdb status --json --wait 30                              # readiness probe: polls the ping up to 30 s
mdb doctor --json | jq '.checks[] | select(.status=="fail")'
mdb backup list --json | jq -r '.archives[0].name'
mdb rs status --json | jq '.members[] | select(.state!="SECONDARY")'
```

`mdb status --wait <seconds>` polls `mongosh` ping every second until MongoDB answers (or the deadline):
`mdb restart && mdb status --wait 60` is a one-liner readiness gate. Exit 0 only if the unit is active
**and** the ping is not `fail` (a `skipped` ping — no password, no mongosh — does not fail the command).

### `mdb apply` — converge, don't reinstall

`install` builds a server from scratch; `apply` makes a **running** server match the config and does nothing
when it already does:

```bash
mdb apply --dry-run
# ✓ would rewrite /etc/mongod.conf (differs from the rendered config)
# ✓ would restart mongod (config changed)
# apply --dry-run: changes pending

mdb apply
# ✓ rewrote /etc/mongod.conf
# ✓ restarted mongod (config changed)
# apply: converged

mdb apply          # second run
# · /etc/mongod.conf is up to date
# · mongod is active
# apply: nothing to do — already up to date
```

- the rendered `mongod.conf` is compared with `/etc/mongod.conf` (`sudo cat`) — rewritten only when it differs;
- the service is restarted when the file changed, started when it is not active, left alone otherwise;
- `--json` prints `{ok, changed, actions:[{id, title, status, detail}]}`; exit 1 when a step fails.

### Non-interactive — `MDB_YES=1`

Every confirmation (`uninstall`, `deploy`, `backup uninstall`, `backup restore`, `user drop`) accepts `--yes`;
`MDB_YES=1` acts as `--yes` for the whole run (CI): `MDB_YES=1 mdb uninstall --purge`. In a shell without a
TTY and without `--yes`/`MDB_YES`, a command that would prompt fails with `CONFIRM_REQUIRED` instead of hanging.

### `mdb completion bash|zsh|fish`

```bash
eval "$(mdb completion bash)"                        # ~/.bashrc
eval "$(mdb completion zsh)"                         # ~/.zshrc
mdb completion fish > ~/.config/fish/completions/mdb.fish
```

Built from the live command tree (commands and their sub-commands: `config`, `backup`, `secret`, `keyfile`,
`tls`, `rs`, `user`, `backup restore`, …).

### Smaller conveniences

```bash
mdb logs --journal --since 1h --grep error      # journald, last hour, errors only (--grep: grep -E)
mdb logs --grep "conn.*failed"                  # filter the log file
mdb backup restore --latest                     # the newest archive, no name to copy
mdb config path                                 # the file + WHY it was picked (--config, env, project, global)
```

`mdb config path` now explains the origin and mentions an ignored global config:

```
/…/mon-projet/config.json   (project config, found from /…/mon-projet)
  /root/.config/mdb/config.json exists too — ignored while the project config.json is present
```

## What `mdb install` does

| Step | MongoDB Community (Debian / Ubuntu) | Percona Server for MongoDB |
| --- | --- | --- |
| Prerequisites | `apt-get install -y gnupg curl` | `apt-get install -y gnupg curl wget lsb-release` |
| Key / repo tool | GPG key `https://pgp.mongodb.com/server-8.0.asc` → `/usr/share/keyrings/mongodb-server-8.0.gpg` | `wget https://repo.percona.com/apt/percona-release_latest.$(lsb_release -sc)_all.deb && sudo dpkg -i …` |
| APT repo | `repo.mongodb.org/apt/debian <codename>/mongodb-org/<8.0\|8.3> main` (or `/ubuntu … multiverse`) | `sudo percona-release enable psmdb-80 release` (`psmdb-83` for 8.3) |
| Install | `apt-get install -y mongodb-org` (or the component packages when `install.shell` / `install.tools` is off) | `sudo apt-get install -y percona-server-mongodb` (same) |
| Config | write `/etc/mongod.conf` from the JSON config | same |
| Service | `systemctl daemon-reload && systemctl enable --now mongod` | same |

Extra steps follow the config: `apt-mark hold` (`install.aptHold`), `ufw allow` (`firewall.enabled`), the
auth bootstrap (`auth.enabled` → write the conf `authorization: disabled`, start, `mongosh` createUser,
write the conf `authorization: enabled`, restart).

The distribution is read from `/etc/os-release` (`ID`, `ID_LIKE`, `VERSION_CODENAME`, `UBUNTU_CODENAME`) and the
architecture from `process.arch` (`amd64` / `arm64`). Any other OS or architecture is refused with the manual steps.
`MDB_OS_RELEASE=<file>` overrides the os-release file — useful to preview a plan for another distribution.

The CLI is built with [commander](https://www.npmjs.com/package/commander): the command tree lives in `lib/cli.ts`,
`bin/mdb.ts` is a thin entry that loads the version and parses the arguments.

## Development

```bash
bun test
bunx tsc --noEmit -p tsconfig.json
```

The backlog — what is left to take from the Percona Server for MongoDB 8.0 documentation — lives in
[`features/`](features/README.md): [`open/`](features/open/) for pending, [`closed/`](features/closed/) for done.
