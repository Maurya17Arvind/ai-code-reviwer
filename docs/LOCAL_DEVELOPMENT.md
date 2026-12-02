# Local Development

> Verified on Windows 11 (PowerShell + Git Bash), 2026-11-23.

## 1. Prerequisites

| Tool           | Version             | Check                                                  |
| -------------- | ------------------- | ------------------------------------------------------ |
| Node.js        | 24.15.x (`.nvmrc`)  | `node --version` — with nvm-windows: `nvm use 24.15.0` |
| pnpm           | 10.32+              | `pnpm --version` (or `corepack enable`)                |
| Docker Desktop | 29+ with Compose v2 | `docker info`                                          |
| Git            | 2.4x                | `git --version`                                        |

Recommended on Windows (admin PowerShell): enable long paths —
`New-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem' -Name LongPathsEnabled -Value 1 -PropertyType DWORD -Force`
and `git config --global core.longpaths true`.

## 2. First-time setup

```powershell
pnpm install                     # also applies patches/ and runs `prisma generate`
Copy-Item .env.example .env      # then replace every change-me value with long random strings
pnpm infra:up                    # PostgreSQL 18.7 + Redis 8.10 + Mailpit (waits until healthy)
pnpm db:migrate                  # apply migrations
pnpm check                       # lint + typecheck + unit tests + build (all projects)
pnpm test:integration            # containers (db/api/worker) + real temp git repos (git/cli)
```

## 3. Running the apps

| Command                                                   | What                                        | URL                                    |
| --------------------------------------------------------- | ------------------------------------------- | -------------------------------------- |
| `pnpm dev:api`                                            | NestJS API (watch)                          | http://127.0.0.1:3000/api/health/ready |
| `pnpm dev:worker`                                         | BullMQ worker (watch)                       | http://127.0.0.1:3001/health/ready     |
| `pnpm dev:dashboard`                                      | Angular dev server; `/api` proxied to :3000 | http://localhost:4300                  |
| `pnpm nx build cli && node dist/apps/cli/main.js changes` | CLI (see CLI.md)                            | —                                      |

The dashboard runs on **4300** (4200 is commonly taken on this machine).

### First sign-in to the dashboard (Phase 7)

Build the operator CLI once (`pnpm nx build api`), then create a user and give them a password:

```powershell
node dist/apps/api/admin.js users-create --email you@example.com --name "Your Name"
node dist/apps/api/admin.js users-setup-link --email you@example.com   # open the printed link, choose a password
# or, for local development only (the password is read from the environment, never from argv):
$env:ACRA_NEW_PASSWORD = 'a long passphrase'; node dist/apps/api/admin.js users-set-password --email you@example.com
```

Sign in at http://localhost:4300 and create an organization, which makes you its owner. Invite teammates from
**Members**: they join when they accept the invitation.

### Plans and limits in development (Phase 10)

`PLANS_ENFORCED=false` in `.env.example` keeps every organization unlimited. To try limits, set it to `true`,
restart the API and worker, and assign plans with the operator CLI:

```powershell
node dist/apps/api/admin.js plans-show --org acme
node dist/apps/api/admin.js plans-assign --org acme --plan team
```

### E-mail in development (Phase 9)

`.env.example` sends all mail to the **Mailpit** container: nothing reaches real inboxes. Open the inbox at
http://127.0.0.1:8025 to read messages and follow their links (invitations, password resets, sign-up
confirmations). `SIGNUP_ENABLED=true` shows "Create one" on the sign-in page.

To try the platform without mail, remove `MAIL_SMTP_URL` and `MAIL_FROM` and set `MAIL_ENABLED=false` and
`SIGNUP_ENABLED=false`. Invitation links are then shown to the inviting admin instead.

Optional dashboard features need API configuration (see `.env.example`):

- connecting GitLab projects from the dashboard needs `CREDENTIALS_MASTER_KEY` for the API;
- registering webhooks needs `WEBHOOK_PUBLIC_BASE_URL`.

### Integration tests never touch your development data (Phase 8)

`pnpm test:integration` creates and migrates a separate database `<POSTGRES_DB>_test` (for example
`acra_test`) on the same PostgreSQL server and uses Redis database 1, which is flushed at the start of
each run. A running development worker (Redis database 0) never picks up test jobs. Set
`ACRA_TEST_USE_DEV_DB=1` only if you really want the old shared behaviour.

### Load test

```powershell
# API against the test database, rate limiting off, then:
node tools/load-test/load-test.mjs --base http://127.0.0.1:3100 --findings 20000 --requests 1000 --concurrency 20
```

## 4. Everyday commands

| Command                                   | Purpose                                                   |
| ----------------------------------------- | --------------------------------------------------------- |
| `pnpm nx affected -t lint typecheck test` | Only what changed vs `main`                               |
| `pnpm nx run <project>:test`              | Unit tests of one project                                 |
| `pnpm nx run <project>:integration`       | Integration tests (api, worker, database)                 |
| `pnpm format` / `pnpm format:check`       | Prettier                                                  |
| `pnpm db:migrate:dev`                     | Create + apply a migration after editing `schema.prisma`  |
| `pnpm db:studio`                          | Browse data                                               |
| `pnpm infra:down`                         | Stop containers (data volumes are kept); add `-v` to wipe |
| `pnpm nx graph`                           | Visualise the project graph and boundaries                |

## 5. Troubleshooting

| Symptom                                                              | Fix                                                                                                               |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `Invalid environment configuration: - DATABASE_URL: is required`     | Create `.env` from `.env.example`; values must match the Compose passwords                                        |
| `ERR_PNPM_UNKNOWN ... copyfile` on Windows                           | A process holds files in `node_modules` (often the Nx daemon): `pnpm nx daemon --stop`, then retry                |
| Nx generator fails with `Command failed: pnpm install` in PowerShell | Run generators from Git Bash, or run `pnpm install` afterwards — the files are generated correctly                |
| `Package subpath './node/index' is not defined by "exports"`         | The Nx patch was not applied: run `pnpm install` (see ADR-015)                                                    |
| `npm warn Unknown project config "strict-peer-dependencies"`         | Harmless; these are pnpm settings. Use `pnpm` instead of `npm`/`npx`                                              |
| Changing Postgres passwords in `.env` has no effect                  | The init script only runs on an empty volume: `docker compose down -v` (destroys local data) then `pnpm infra:up` |
| Port already in use                                                  | `Get-Process -Id (Get-NetTCPConnection -LocalPort 3000 -State Listen).OwningProcess`                              |
