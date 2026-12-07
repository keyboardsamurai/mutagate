# Performance measurements

Run `npm run test:performance` with Node 22. `MUTAGATE_PERF_COUNT` sets the number of measured calls per small path (default 100, nightly 1,000). Large-tree paths use at most 100. Each path has five warmup calls. The gate uses the plain p95 of the uninstrumented hook calls: 80 ms for ordinary hooks, 300 ms for large-tree SessionStart, test edits and Rust inline-test checks. The direct runtime and large-tree report drain are reported without a budget. JVM Runner budgets are separate and unchanged.

For every call, the benchmark runs the hook, bare Node (`node -e ''`), then the engine with `--help`, in that order. Neither control reads session state. Controls have no effect on the exit code. They add spacing between edits, so a change in handler contention can differ from a run with back-to-back edits. A paired slow control is evidence about its neighbourhood, not a simultaneous observation of the hook.

The JSON on stdout (the nightly `performance.json` artifact) retains these fields:

- `samples_ms[path]`: hook times, in run order, without warmups.
- `controls_ms[path].bare` and `.help`: the controls paired with each hook sample.
- `sample_started_ms[path]`: the matching hook start times, in epoch milliseconds.
- `prepare_samples_ms[path]`: payload construction and JSON encoding before the child starts. In a drain, this includes the fixture Outbox rewrite. `spawn_samples_ms[path]` and `spawn_distribution_ms[path]` exclude that preparation. The gate still uses the original inclusive figure; the separate figure is diagnostic.
- `distribution_ms` and `control_distribution_ms`: p50, p90, p95, p99 and max. Percentiles use the nearest rank, with no interpolation or removed samples. These summaries also go to stderr, so the job log keeps them.
- `profile_pairs[path]`: a second pass of up to 100 calls per path, after five warmups. Each record has hook and control times, a start time and a sample id. Warmups are marked.
- `profile`: process records from that second pass. Join on `sample`. `kind` distinguishes the hook from its detached handler and other processes. `events` gives start times and durations for the measured steps. `values` and `counts` give totals per process. CPU time and process resource counters are also retained.

Only the second pass loads `test/performance-profile.cjs`. The preload adds observers in memory; it does not edit the engine file. It measures engine and helper loading, context, Registration, Target resolution, state writes, lock acquisition and retry waits, Fingerprints, Result reads, Git, process starts and the Copilot payload, session and Outbox steps. A missing source anchor fails the diagnostic. Its files stay under the ignored cache tree, outside the project inputs.

Within `state_write`, `state_io.*` splits directory creation, temp-file open, write, close, rename, reads, and file or directory sync calls. Node hides open/write/close in its native UTF-8 string fast path. The profile pass passes the same bytes as a Buffer to the ordinary `writeFileSync` path so these operations can be observed. The uninstrumented calls keep their original path. `writeFile` includes open, write and close; do not add them. Zero counts are retained. The current `atomic` calls neither `fsync` nor a read-back (ADR-0023); the cache-lock model checks visibility at rename and process interleavings, not survival of a machine crash or power loss.

Each `state_writes` record has its own id, interval, written byte count, temp and target paths relative to the cache, and `same_directory`. The matching filesystem events carry `write_id`. `directory_io` records operations in a state directory, including the private lock files, so records of different profiled processes can show overlapping writers. It cannot see unprofiled processes or kernel writeback. Git invocations have timing spans, but Git's filesystem calls are not observed. These records show overlap, not by themselves a collision that caused a stall.

Profile times include nested calls. For example, `updateState` includes `lock` and `state_write`, and Registration includes Target resolution. Do not add these totals. The observer changes timing and adds an exit-time write; profiled calls never decide a budget. A slow profiled call is a new observation, not the internal trace of an earlier uninstrumented call. Handler event times can show overlap with later calls, but overlap alone does not establish a cause.

The test uses the same fixed fixture and plain-p95 decision on every run. A single green run does not explain an earlier red run. Keep failed runs and the full distributions when comparing machines or proposing a release criterion.
