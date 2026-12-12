# FairyHale Kennel Management

A small, server-rendered web app for kennel staff to record the time and activities they spend with each animal, keep animal profiles, track recurring kennel chores, and leave an immutable audit trail of every action.

**Stack:** Node 22 · Express · EJS · PostgreSQL 16 · Docker · GitHub Actions · DigitalOcean App Platform + Managed Postgres.

## Features

| Area | What it does |
|---|---|
| **Animal profiles** | Name, type, breed, age (from DOB or an estimate), dietary requirements, medications, notes. Archive instead of delete so history is preserved. |
| **Activity log** | Staff log activity type + minutes per animal (with optional backdating and notes). Per-animal history and 7-day breakdown. |
| **Kennel tasks** | General chores with a frequency (daily, twice daily, weekly, …). Status flips to *due soon* / *overdue* automatically; anyone can mark done. |
| **Roles** | `admin` manages tasks, users, reports and the audit log; `user` logs activity and completes tasks. Admins cannot demote or deactivate themselves. |
| **Immutable audit log** | Every create/update/archive/login/logout/export is appended with a **database-assigned timestamp**. `UPDATE`, `DELETE` and `TRUNCATE` on `audit_log` are blocked by triggers; client-supplied timestamps are overwritten. Before/after JSON snapshots are stored. CSV export. |
| **Reports** | Time by animal, by staff member, by activity type over 7/30/90 days. |

Security basics: bcrypt (cost 12), server-side sessions in Postgres, CSRF double-submit tokens, Helmet headers, login throttling, `HttpOnly`/`Secure`/`SameSite` cookies, TLS to the database with CA verification in production.

## Run locally

**With Docker Compose (easiest):**

```bash
docker compose up --build -d
docker compose exec app npm run migrate
docker compose exec app npm run seed      # creates admin + demo data (SEED_DEMO_DATA=true in compose)
open http://localhost:8080                # admin / ChangeMe-Now-1234
```

**Without Docker:** you need Postgres running, then

```bash
cp .env.example .env     # edit DATABASE_URL, SESSION_SECRET, ADMIN_PASSWORD
npm install
npm run migrate && npm run seed
npm run dev
```

`npm test` runs the audit-log immutability tests against `DATABASE_URL`.

## Deploy to DigitalOcean

Code lives on **GitHub** (`d4llion-oss/fairyhale-kennel`). **GitHub Actions** (`.github/workflows/ci.yml`) runs the test suite and a Docker build on every push/PR. **DigitalOcean App Platform** watches `main` and rebuilds the Dockerfile on every push; the container's start script runs the (idempotent) migration + admin seed before starting the server. All tables live in a dedicated `kennel` schema.

### One-time setup

1. Authorize the DigitalOcean GitHub app for the repo (App Platform → Create → GitHub).
2. Create a managed Postgres cluster (Basic, smallest plan) named `fairyhale-kennel-db` in the same region. App Platform's inline "dev database" will **not** work: on Postgres 15+ it connects as a non-owner role that cannot create tables.
3. `doctl apps create --spec .do/app.yaml` — this attaches the cluster as a trusted source and wires `DATABASE_URL` / `DATABASE_CA_CERT`.
4. Set the two secrets in the app's settings: `SESSION_SECRET` (`openssl rand -hex 32`) and `ADMIN_PASSWORD`.

After that, every push to `main` that passes CI is deployed automatically.

### Notes for production

- Set `production: true` on the database for a real managed cluster with backups; `false` gives the cheap dev database.
- The migration job is idempotent and re-runs on every deploy; schema changes go in `src/db/schema.sql` using `IF NOT EXISTS` / `CREATE OR REPLACE` patterns (or add a migrations tool when the schema starts changing often).
- The audit log is the system of record — never grant the app user `TRUNCATE`/`DROP` on it, and consider a periodic export to object storage (Spaces) for off-system retention.
- Login throttling is in-process; if you scale to more than one instance, move it to Redis or rely on App Platform's rate limiting.

## Project layout

```
src/
  server.js          Express app, sessions, CSRF, routing
  db/schema.sql      Tables, enums, audit-log immutability triggers
  db/migrate.js      Applies schema.sql
  db/seed.js         Admin account + optional demo data
  lib/               auth guards, audit helper, formatting helpers
  routes/            auth, dashboard, animals, activities, tasks, admin
  views/             EJS templates
  public/app.css     Styles
test/                Audit immutability tests
.do/app.yaml         DigitalOcean App Platform spec
.github/workflows/   CI: tests + docker build
Dockerfile, docker-compose.yml
```

## Medication schedules & e-mail reminders

Each medication can have a time of day per daily dose (one for once daily, two for twice daily, three for three times daily). The dose checkboxes on the animal page show those times.

Tick **Send me a reminder by e-mail** and list up to five addresses, and the app e-mails them when a dose time arrives and that dose has not been ticked yet. A scheduler inside the server checks once a minute; each (medication, dose time) is sent at most once and the outcome is listed under **Dose history → Reminders**. Reminders are not sent for "as needed" medications, and every-other-day / weekly / monthly medications are only reminded on the days they are due (anchored to the day they were added).

E-mail uses the same provider switch as the dog-secret-santa app: set `EMAIL_PROVIDER=sendgrid`, `SENDGRID_API_KEY`, `EMAIL_FROM` (a verified sender on the fairyhale.com domain) and `PUBLIC_URL` on the app. With `EMAIL_PROVIDER=off` nothing is sent and due reminders are logged as *skipped*. **Send a test reminder now** (in a medication's Edit menu) checks the setup.
