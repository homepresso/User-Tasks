# Scaling a self-hosted UserTasks

How big a machine to start with, how to add app replicas and workers, how
database connections add up, and what to do about backups, logs and
monitoring. The installers pick a memory profile for you; everything here is
for when you outgrow it or plan ahead.

## Sizing tiers

The installers measure the memory Docker has and write one of three profiles
into `.env` (`lib/install/sizing.ts`; `USERTASKS_HOST_SIZE=small|standard|large`
overrides the measurement):

| Tier | Host | Typical load | App | Worker | Postgres | Workflow jobs at once | DB pool per process |
|---|---|---|---|---|---|---|---|
| small | under 6 GB for Docker (4 GB VM, 8 GB Windows PC, Raspberry Pi 5) | up to ~50 people, ~30 runs/min | 1 GB cap, 512 MB heap | 512 MB, 320 MB heap | 640 MB, `shared_buffers` 128MB, 40 connections | 2 | 5 |
| standard | 6–14 GB, 2–4 vCPU | up to ~300 people, ~150 runs/min | 1.5 GB, 768 MB heap | 768 MB, 512 MB heap | 1 GB, 256MB, 60 connections | 5 | 10 |
| large | 14 GB or more, 4–8 vCPU | up to ~1,000 people, ~400 runs/min on one app container | 3 GB, 2 GB heap | 1 GB, 768 MB heap | 4 GB, 2GB, 120 connections | 10 | 20 |

"People" are people using it during the working day (each open page holds one
live-update connection); "runs" are typical workflows (a form, a few
decisions, a task, an email or HTTP call). Long AI or document steps count
several times over. The numbers come from load tests on one machine (see
[Measured](#measured) below): plan with headroom and watch the signals in
[Monitoring](#monitoring).

Database size grows mainly with workflow logs (about 26 KB per run with the
default step logging) and attachments (which live in object storage, not
Postgres): 100,000 runs a month is roughly 2.5 GB of logs a month before
retention removes them.

Every value in the profile is an ordinary `.env` setting (see
`deploy/compose/small-host.env` and `deploy/compose/large-host.env`), so you can
tune one without the others. A `*_MEM_LIMIT` of 0 removes that container's cap.

## Where work runs

| Process | Runs | How many |
|---|---|---|
| `app` (`node server.js`) | pages, the REST API, MCP, live updates (SSE), and queued workflow runs (`/api/workflows/process`, `WORKFLOW_CONCURRENCY` at a time) | 1 or more behind a load balancer |
| `worker` (`node worker.cjs`) | the minute tick: schedules, retries, lease recovery, sweeps; it kicks the app to process the queue | 1 or more: one leader ticks (advisory lock), the others stand by |
| processing workers (`node worker.cjs --processor`) | queued workflow runs off the web process | Processing add-on only |

In the free edition queued workflows run in the app containers: the worker
container only schedules and kicks them (`INTERNAL_APP_URL`). To keep heavy
workflows from slowing pages, add app replicas (each runs its own share of the
queue) or use the Processing add-on's separate workers. The standalone
profile runs the scheduler in the `worker` container (`SCHEDULER_IN_PROCESS=false`).

## Several app replicas and workers

Everything that has to agree across processes goes through Postgres or the
shared cache store, so replicas need no sticky sessions:

- **Rate limits, API request budgets, live-update stream caps, credential and
  settings cache invalidation**: the cache store. Deployments default to
  `postgres` (an UNLOGGED table in the app database) or `redis` when
  `CACHE_REDIS_URL` is set; the standalone profile uses the bundled Valkey.
  The in-process `memory` store is only the default for a development server:
  with it, every limit would multiply by the number of processes.
- **Queued work**: claimed with leases (`claim_jobs`, `FOR UPDATE SKIP
  LOCKED`); a crashed replica's jobs are recovered when their lease runs out.
  With more than one workspace, one workspace may hold at most half the
  processor concurrency in running jobs (`workflows.max_jobs_per_workspace`,
  0 = automatic; set a number to fix it).
- **Live updates (SSE)**: each replica LISTENs on its own database connection
  (`REALTIME_DATABASE_URL`, session mode), so an update made on one replica
  reaches pages connected to any other. A reconnect to a different replica
  resyncs.
- **Scheduler**: one leader per minute (`pg_try_advisory_lock` on
  `SCHEDULER_DATABASE_URL`), any number of standbys.
- **Sessions**: signed cookies (built-in auth) checked against the database;
  any replica can serve any request.

With Docker Compose, put a reverse proxy in front and run several app
containers. The `app` service publishes a fixed host port, so for more than one
replica remove `ports:` from it (a `docker-compose.override.yml`) and let the
proxy reach `app:3000` on the Compose network, e.g. nginx:

```nginx
upstream usertasks { server app:3000; keepalive 32; }   # Docker DNS round-robins the replicas
server {
  listen 443 ssl http2;
  client_max_body_size 50m;          # FORM_UPLOAD_MAX_BODY_MB
  location / {
    proxy_pass http://usertasks;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_buffering off;             # live updates (SSE)
    proxy_read_timeout 1h;
  }
}
```

then `docker compose --profile standalone up -d --scale app=3`. Set
`TRUSTED_PROXY_HOPS=1` (the installers and the setup wizard ask "Is UserTasks
behind a reverse proxy or load balancer?"): with the default `0` every visitor
would share the proxy's address for per-IP limits. On Kubernetes the Helm chart
sets it to 1 when ingress or gateway is enabled; `app.replicas` and
`worker.replicas` scale the deployments.

## Database connections

Each process opens at most:

| Process | Connections |
|---|---|
| app | `DATABASE_POOL_MAX` (default 10) + `AUTH_DATABASE_POOL_MAX` (built-in auth, default 5) + 1 LISTEN (live updates) + 1 scheduler leader lock when the scheduler runs in it |
| worker | `DATABASE_POOL_MAX` + 1 leader lock |
| migrate, admin CLI | 1–2 while they run |

Keep `max_connections` above the sum plus ~10 for maintenance:
`(app replicas × 17) + (workers × 11) + 10` at the defaults. Three app replicas
and one worker need about 72, so raise `POSTGRES_MAX_CONNECTIONS` (or lower
the pools) before scaling out.

From about four app replicas, put PgBouncer in transaction mode in front of
Postgres for the pools (`--profile pgbouncer`, `DATABASE_URL=…@pgbouncer:5432`).
LISTEN, migrations and the scheduler's advisory lock need a real session, so
`REALTIME_DATABASE_URL`, `MIGRATION_DATABASE_URL` and `SCHEDULER_DATABASE_URL`
stay pointed at Postgres directly. A good PgBouncer start: `DEFAULT_POOL_SIZE`
about 2 × Postgres vCPUs, `MAX_CLIENT_CONN` ≥ the sum of the app pools.

## Request size limits

Self-hosted there is no platform body limit, so the app enforces its own
(`lib/request-body-guard.ts`): 5 MB for every address (`REQUEST_MAX_BODY_MB`)
except upload routes, `/api/v1`, `/api/mcp`, webhooks with their own caps and
signed-in server actions, which may use `FORM_UPLOAD_MAX_BODY_MB` (default 50,
fixed at build time). Set the reverse proxy's limit (`client_max_body_size`) to
the same maximum.

## Backups and point-in-time recovery

`usertasks backup` takes a logical dump plus the files and `.env`, which is
fine for small installs and before upgrades. For anything people depend on,
add continuous WAL archiving so you can restore to any moment:

- **pgBackRest** or **WAL-G** against the `postgres` container's data volume
  (or your own Postgres): a weekly full backup, daily differentials and
  continuous WAL archiving to object storage. That gives an RPO of about one
  WAL segment (seconds to a minute) and an RTO of the restore time (roughly
  10–30 minutes per 100 GB).
- **Managed Postgres** (RDS, Azure Database for PostgreSQL, Cloud SQL) has
  point-in-time recovery built in: set the retention window (7–35 days) and
  point `DATABASE_URL` at it.
- Back up object storage too (MinIO bucket replication or versioning, or your
  cloud's), on the same schedule: database rows reference stored files.
- Test a restore every quarter into a scratch environment.

`app_cache.entries` is UNLOGGED and holds nothing that needs restoring.

## Log retention

Workflow and integration call logs are kept for each workspace's
`log_retention_days` (default 365) and removed by the daily cleanup job;
finished queue rows after 7 days (`QUEUE_RETENTION_DAYS`), agent runs after 90
days, the event-export outbox after 72 hours. At high volume shorten the log
retention per workspace rather than letting the
database grow (`update tenants set log_retention_days = 90 where …`; there is
no screen for it yet), and ship logs you must keep longer to your SIEM with
log export (Splunk, Datadog, OTLP, webhook).

## Monitoring

- **Health**: `GET /api/health` (process up) and `GET /api/ready` (503 while
  the database is unreachable) for load balancer and container health checks;
  the worker's heartbeat file (`WORKER_HEARTBEAT_FILE`) for its container.
- **Database**: connections in use against `max_connections`, replication or
  archive lag, `pg_stat_statements` top queries, table bloat on
  `workflow_runs`, `workflow_logs`, `workflow_queue`.
- **Queue**: pending jobs and the oldest pending job's age
  (`select count(*), min(created_at) from workflow_queue where status = 'pending'`);
  sustained growth means more app replicas or a higher `WORKFLOW_CONCURRENCY`.
- **App**: container memory against its cap (heaps near the cap mean GC
  pressure), 503 responses with `Retry-After` (database timeouts,
  `DB_REQUEST_TIMEOUT_MS`, default 10 s) and 429s (rate limits and API budgets
  per key and workspace, Settings → Limits).
- **Logs**: export the event stream (Settings → Log export) to your log
  platform and alert on authentication failures and workflow error rates.

## Measured

Load tests on one developer machine (Apple silicon, 16 performance cores,
shared with other workloads), production build (`next start`), built-in
auth, `DB_PROVIDER=postgres`, cache `postgres`; one app process unless noted.
The per-key and per-workspace API budgets were raised for the single-key
throughput rows.

| Test | Result |
|---|---|
| `GET /api/v1/me` (API key) | 365 req/s at 10 connections (p50 26 ms), 375 at 50 (p50 129 ms) |
| `GET /api/v1/tasks?limit=50` (60k tasks) | 240 req/s (p50 40 ms); 235 at 50 connections |
| `GET /api/v1/workflows` (300 workflows) | 347 req/s (p50 27 ms) |
| `GET /api/v1/data-tables/:id/rows?limit=50` (100k rows) | 220 req/s (p50 42 ms); 139 at 50 connections |
| Data-table full-text search (100k rows) | 13–32 req/s; the grid guard sheds the excess with 429 |
| `GET /api/v1/events?limit=100` | 150 req/s (p50 61 ms) |
| `GET /login` (page render) | 86 req/s (p50 106 ms) |
| Wrong-secret flood on a real key prefix | answered 429 at 535 req/s (p50 16 ms) after 10 failures: no bcrypt per request, other users unaffected (was 13 req/s and a stalled server) |
| Queue: 520 simple workflow runs, one app process, `WORKFLOW_CONCURRENCY` 5 | drained in 7 s (about 3,900 runs/min) |
| Noisy neighbour: 60 long loop jobs in workspace C, then 20 jobs in B | B's average wait 31.6 s (was 99.9 s), C never holds more than its cap |
| 100 event streams from one key | 5 accepted, 95 refused with 429 (was 100 open, 103 polling queries/s) |
| Database hung (requests never answered) | API answers 503 with `Retry-After: 5` and pages render their fallback within the 10 s timeout (was hanging 60 s and more) |

A typical person at work produces a few requests a minute (page loads, saves,
live-update reconnects), so one app process of the large tier serves well
over a thousand people on these numbers; the tiers above keep a wide margin
for workflows, reports and imports running on the same processes.
