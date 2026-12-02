# Bench results: heavy-final-walcompress

Updated 2026-12-02T13:34:49.698Z.

| Environment | |
|---|---|
| machine | Apple M1 Pro |
| cpus | 10 |
| memory_gb | 32 |
| os | darwin 27.0.0 arm64 |
| node | v20.19.5 |
| git_commit | 03bc88515 |
| git_branch | perf-heavy |
| supabase_cli | 3.5.0 |
| postgres_server | 17.12 |
| docker | 28.3.2 |

## kitchen-sink

_ran 2026-12-02T13:34:51.421Z in 33.0 s_

**Kitchen sink (in-process executeWorkflow, include_human_step=false)**

| batch | wall ms | ms/run | steps/s | peak RSS MB | peak heap MB | loop lag p95 ms | loop lag max ms | DB round trips | DB KB sent | WAL KB | workflow_runs updates | run row KB | checkpoint peak KB | polls | poll p50 ms | poll p50 KB | poll incr p50 KB | poll incr p50 ms |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sequential×5 | 14551 | 2910 | 72 | 360 | 173 | 3 | 29 | 654 | 1458 | 7387 | 201 | 34 | 5 | 7 | 30.2 | 248 | 2 | 12 |
| concurrent×5 | 3487 | 697 | 291 | 316 | 161 | 3 | 14 | 587 | 1422 | 6770 | 113 | 34 | 2 | 1 | 25 | 248 | — | — |
| waiting run: 10 polls | — | — | — | — | — | — | — | — | — | — | — | — | — | 10 | 34 | 513 | 41 | 20.8 |

- Installed kitchen sink 03532939-76b1-4a47-b158-9fbc7aff8465 (version d25df5f3-7dac-4dfc-802a-7a81a486bca6); 344 steps, 420 edges, 85 checks.
- concurrent×5: 3/5 not completed — failed: Add user to role failed: duplicate key value violates unique constraint "user_roles_tenant_id_user_id_role_id_key"
- Runs are in-process (this Node process plays the Next.js server). Peak RSS/heap are of this process, incl. the harness (~baseline after warm-up).
- Poll = automations.processView via runUiRead every 2 s while a run of the workflow is running (service role, full run scope); "incr" = polls after the first. "waiting run" row: poll p50 ms/KB columns = the first read; incr = the 9 later reads.
- Event-loop lag = how late a 20 ms timer fired during the batch (what a page request queued behind the run would wait).
