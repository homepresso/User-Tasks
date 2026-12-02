# Bench results: heavy-baseline

Updated 2026-12-02T13:32:46.905Z.

| Environment | |
|---|---|
| machine | Apple M1 Pro |
| cpus | 10 |
| memory_gb | 32 |
| os | darwin 27.0.0 arm64 |
| node | v20.19.5 |
| git_commit | 5a0112a1d |
| git_branch | HEAD |
| supabase_cli | 3.5.0 |
| postgres_server | 17.12 |
| docker | 28.3.2 |

## kitchen-sink

_ran 2026-12-02T13:32:48.665Z in 33.3 s_

**Kitchen sink (in-process executeWorkflow, include_human_step=false)**

| batch | wall ms | ms/run | steps/s | peak RSS MB | peak heap MB | loop lag p95 ms | loop lag max ms | DB round trips | DB KB sent | WAL KB | workflow_runs updates | run row KB | checkpoint peak KB | polls | poll p50 ms | poll p50 KB | poll incr p50 KB | poll incr p50 ms |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sequential×5 | 15433 | 3087 | 68 | 362 | 176 | 3 | 37 | 852 | 1481 | 9720 | 439 | 34 | 10 | 7 | 36.4 | 386 | — | — |
| concurrent×5 | 3934 | 787 | 263 | 359 | 167 | 3 | 7 | 793 | 1464 | 9052 | 126 | 34 | 2 | 1 | 35.8 | 386 | — | — |
| waiting run: 10 polls | — | — | — | — | — | — | — | — | — | — | — | — | — | 10 | 44 | 643 | 643 | 36.5 |

- Installed kitchen sink 03532939-76b1-4a47-b158-9fbc7aff8465 (version d25df5f3-7dac-4dfc-802a-7a81a486bca6); 344 steps, 420 edges, 85 checks.
- concurrent×5: 4/5 not completed — failed: Kitchen sink failed: 1 of 75 checks failed (gov_remove); 75 + 10 skipped of 85 ran
- Runs are in-process (this Node process plays the Next.js server). Peak RSS/heap are of this process, incl. the harness (~baseline after warm-up).
- Poll = automations.processView via runUiRead every 2 s while a run of the workflow is running (service role, full run scope); "incr" = polls after the first. "waiting run" row: poll p50 ms/KB columns = the first read; incr = the 9 later reads.
- Event-loop lag = how late a 20 ms timer fired during the batch (what a page request queued behind the run would wait).
