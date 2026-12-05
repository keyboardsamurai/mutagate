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

A kill cuts before the call or after each file write, append or rename under the data directory. This includes private lock files, logs, the native probe, and the temporary files and renames of mutagate.mjs#atomic.
Subsequent writes, spawns and the answer of the cut call have no effect on the observed state.
A busy fault fails one private session lock creation in mutagate.mjs#lock. The call can recover and answer.
The b3-real-busy row also drives the five-second lock timeout at the second lock acquisition.
PIT and cargo-mutants have runner stand-ins. The Java mutation survives a missing assertion or changed source. The Rust mutation survives the inline weak test.

## Baseline

| Run | Observed on macOS, Node 22 |
| --- | --- |
| Default | 483 cuts across 11 scenario/order pairs. 363 pass, 118 reproduce known gaps, and two cut the native call before it starts. The additional real lock-timeout row reproduces B3. |
| Mutants | All four reproduce their designated failure. |
| Anchors | All 13 resolve. |

Allow about three minutes for the full check and a few seconds for the mutants.
Use `--only` with a comma-separated list from the table below to replay a scenario.
Exit 1 means an unexpected answer, an unreached fault, a surviving mutant or a broken anchor.
The checker removes its temporary repositories, caches and patched engine copies even when a row fails.

## Rows and mutants

| Scenario | What it checks |
| --- | --- |
| claude-new-weak | Both call orders exercise the event-to-Registration gap. M2 skips Registration in the twin after a cut before the event commit. |
| claude-test-edit-weak | A strong test becomes weak. M5 moves the Result rename after the state commit in mutagate.mjs#publish. |
| claude-target-edit-weak | An edit to the registered Target makes the old pass stale. |
| claude-new-strong | The uncut control passes. No cut produces a below-threshold block. |
| copilot-new-weak | A native write can lose Registration before mutagate.mjs#handleHook spawns the handler. |
| copilot-inline-weak | The first native write adds a weak Rust inline test. Each write through the first Registration has its own cut. |
| copilot-redelivery | The test edit makes the prior report stale. The uncut native write must remove it from the outbox through copilot.cjs#drain. The gate still judges the Target. M6 disconnects the drain. |

M4 calls mutagate.mjs#reached before adding the claimed block to the gate answer. A busy report write then consumes an invisible round.
The checker reads the persistent claims and counts the blocks in actual Stop answers. Each mutant must break its own named row. M6 has no cut: it breaks the uncut run.

## Known gaps and scope

The real hook replays below expect a missing Target and silent Stops. A later write with a new event token can register the test.

- **KNOWN GAP busy-before-Registration.** A busy lock can prevent native Registration or handler startup. In `b3-real-busy` the real lock times out after mutagate.mjs#recordWrite. The Claude twin sees a duplicate and skips Registration.
- **KNOWN GAP kill-after-recordWrite.** Kill the first Claude write after it commits the event. The twin skips the seen test. This is the shipped B3 order formerly injected by M1.
- **KNOWN GAP kill-after-noteEdited.** Kill the native inline write after mutagate.mjs#noteEdited. Stop has no Target and the handler has not started.
- **KNOWN GAP kill-after-repo-path.** Kill the write after mutagate.mjs#markRepo renames the marker. The event exists but Registration has not committed.
- **KNOWN GAP kill-before-event.** A native write cut at a private lock file or temporary state file can also leave no handler or Target. The busy native case formerly injected by M3 is now a baseline witness.

**KNOWN GAP kill-after-claimBlock.** A process can die after mutagate.mjs#claimBlock commits and before the harness gets the answer.
The next Stop still reports the weak test. One block round can be lost. Filesystem state and harness delivery have no shared commit.

**SCOPE.** A native Copilot call killed before its first persistent write can leave neither a Registration nor a handler.
The checker counts that cut separately for a new weak test. Git is required for the native rows. Missing Git prints SKIPPED.
The check covers sequential calls, a single Target, file writes and renames in a writable cache.
It excludes multi-file writes, torn files, overlapping hooks, detached workers, cross-process lock recovery and repeated cuts.
See verify-stop-gate and verify-cache-lock for interleavings. Settle waits are shortened. The real Copilot watchdog timer is outside this check.
Codex, Pi and OpenCode share the write branch. Their envelopes and the unknown harness are outside the matrix.

Run the anchors first when a marker changes. Review covered-file changes since SYNC and rerun the matrix and mutants before updating the baseline.
