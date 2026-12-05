---
name: verify-hook-atomicity
description: Check mutagate PostToolUse and Stop recovery after a hook dies or a session lock is busy. Run after changing registration, publication, delivery, or the gate.
---

# Verify hook atomicity

A weak test must still get a below-threshold block or warning on the next uninterrupted Stop after a single cut.
A busy lock must not consume a block the agent never sees.

## Run

From the repository root with Node 22 or later:

```sh
node .claude/skills/verify-hook-atomicity/check.mjs
node .claude/skills/verify-hook-atomicity/check.mjs --only claude-test-edit-weak
node .claude/skills/verify-hook-atomicity/check.mjs --mutants
node .claude/skills/verify-hook-atomicity/check.mjs --anchors
```

The check drives mutagate.mjs#runHook. It measures the commits and lock acquisitions in each uncut call.
It repeats the same sequence from fresh files for each cut point. It cuts one of the first four calls. The fifth Stop observes recovery.
The two Claude write calls run in both orders. Native Copilot uses the actual handler argv and stdin from copilot.cjs#profile.
A second Copilot scenario starts with an outbox entry and exercises copilot.cjs#drain.
Redirect stdout and stderr to keep evidence. Each failure gives the scenario, call order, call index (zero based), cut type and ordinal.

A kill cuts before the call or after any successful state or Result rename in mutagate.mjs#atomic.
Subsequent writes, spawns and the answer of the cut call have no effect on the observed state.
A busy fault fails one private session lock creation in mutagate.mjs#lock. The call can recover and answer.
The b3-real-busy row also drives the five-second lock timeout at the second lock acquisition.
PIT and cargo-mutants have runner stand-ins. The Java mutation survives a missing assertion or changed source. The Rust mutation survives the inline weak test.

## Baseline

| Run | Observed on macOS, Node 22 |
| --- | --- |
| Default | 239 cuts across 11 scenario/order pairs. 201 pass, 36 reproduce the known gap, and two are outside scope. The additional real lock-timeout row passes. |
| Mutants | All five reproduce their designated failure. |
| Anchors | All 10 resolve. |

The full run took 117 seconds alongside the model and repository tests. The mutant run took 2.4 seconds.
Use `--only` with a comma-separated list from the table below to replay a scenario.
Exit 1 means an unexpected answer, an unreached fault, a surviving mutant or a broken anchor.
The checker removes its temporary repositories, caches and patched engine copies even when a row fails.

## Rows and mutants

| Scenario | What it checks |
| --- | --- |
| claude-new-weak | New Registration survives either call being cut. M1 restores the old mutagate.mjs#recordWrite order and skips seen tests. M2 skips Registration in the twin. |
| claude-test-edit-weak | A strong test becomes weak. M5 moves the Result rename after the state commit in mutagate.mjs#publish. |
| claude-target-edit-weak | An edit to the registered Target makes the old pass stale. |
| claude-new-strong | The uncut control passes. No cut produces a below-threshold block. |
| copilot-new-weak | A busy native write still spawns the handler. M3 removes busy-lock recovery from mutagate.mjs#handleHook. |
| copilot-inline-weak | The first native write adds a weak Rust inline test. Stop still sees the Target after the first durable write. |
| copilot-redelivery | A native write drains a prior report and the gate still judges the Target. |

M4 calls mutagate.mjs#reached before adding the claimed block to the gate answer. A busy report write then consumes an invisible round.
The checker reads the persistent claims and counts the blocks in actual Stop answers. Each mutant must break its own named row.

## Known gap and scope

**KNOWN GAP kill-after-claimBlock.** A process can die after mutagate.mjs#claimBlock commits and before the harness gets the answer.
The next Stop still reports the weak test. One block round can be lost. Filesystem state and harness delivery have no shared commit.

**SCOPE.** A native Copilot call killed before its first persistent write can leave neither a Registration nor a handler.
The checker counts that cut separately for a new weak test. Git is required for the native rows. Missing Git prints SKIPPED.
The check covers sequential calls, a single Target, atomically renamed files and a writable cache.
It excludes multi-file writes, torn files, overlapping hooks, detached workers, cross-process lock recovery and repeated cuts.
See verify-stop-gate and verify-cache-lock for interleavings. Settle waits are shortened. The real Copilot watchdog timer is outside this check.
Codex, Pi and OpenCode share the write branch. Their envelopes and the unknown harness are outside the matrix.

Run the anchors first when a marker changes. Review covered-file changes since SYNC and rerun the matrix and mutants before updating the baseline.
