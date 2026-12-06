---
name: verify-hook-atomicity
description: Check recovery after a hook or marked Worker dies or a session lock is busy. Run after changing the Session base, discovery, Registration, publication, delivery or the gate.
---

# Verify hook atomicity

With a usable Session base or Registration, the next uninterrupted root Stop must account for a weak test after a single cut. A pending Target gets a block or warning. After the run, Stop reports its below-threshold score.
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
Each cut starts from fresh files. The write-hook rows cut one of the first four calls. The fifth Stop observes recovery. Each discovery row cuts its named call and runs recovery to completion.
The two Claude write calls run in both orders. Native Copilot uses the actual handler argv and stdin from copilot.cjs#profile.
A second Copilot scenario starts with an outbox entry and exercises copilot.cjs#drain.
Redirect stdout and stderr to keep evidence. Each failure gives the scenario, call order, call index (zero based), cut type and ordinal.

A kill cuts before the call or after each file write, append, rename or successful Session base link under the repo data directory. This includes private lock files, logs, the native probe, and the temporary files and renames of mutagate.mjs#atomic.
Subsequent writes, spawns and the answer of the cut call have no effect on the observed state.
A busy fault fails one private session lock creation in mutagate.mjs#lock. The call can recover and answer.
The b3-real-busy row also drives the five-second lock timeout at the second lock acquisition.
base.cjs#record:"fs.writeFileSync(tmp" writes a private file. The checker traces base.cjs#record:"fs.linkSync(tmp, file)" and forces the fallback at base.cjs#record:"fs.renameSync(tmp, file)" in a separate row. It normalizes the pid and random suffix before matching cut ordinals. A simulated record timeout exercises the marker at mutagate.mjs#baseError:"atomic(baseOff(c)". Each uncut discovery row must reach its listed boundaries in order.
PIT and cargo-mutants have runner stand-ins. The Java mutation survives a missing assertion or changed source. The Rust mutation survives the inline weak test.

## Baseline

| Run | Observed on macOS, Node 22 |
| --- | --- |
| Default | 565 cuts across 22 scenario/order pairs. 431 pass, 120 reproduce known gaps and two cut the native call before it starts. Eleven show the late-base limit L1 and one the durable timeout marker. The additional real lock-timeout row reproduces B3. |
| Mutants | All nine fail their named row with the expected assertion text. |
| Anchors | All 26 resolve. |

Allow about three minutes for the full check and a few seconds for the mutants.
Use `--only` with a comma-separated list from the table below to replay a scenario.
Exit 1 means an unexpected answer, an unreached fault, a surviving mutant or a broken anchor.
The checker removes its temporary repositories, caches and patched engine copies even when a row fails.

## Coverage at sync commit `bdfd14f`

| Scenario | What it checks |
| --- | --- |
| claude-new-weak | Both call orders exercise the event-to-Registration gap. |
| claude-test-edit-weak | A strong test becomes weak. The Stop after a cut in mutagate.mjs#publish must report the weak Result. |
| claude-target-edit-weak | An edit to the registered Target makes the old pass stale. |
| claude-new-strong | The uncut control passes. No cut produces a below-threshold block. |
| copilot-new-weak | A native write can lose Registration before mutagate.mjs#handleHook spawns the handler. |
| copilot-inline-weak | The first native write adds a weak Rust inline test. Each write through the first Registration has its own cut. |
| copilot-redelivery | The test edit makes the prior report stale. The uncut native write must remove it from the outbox through copilot.cjs#drain. The gate still judges the Target. |
| base-link, base-rename | Cut SessionStart before and after the private write, base publication and repo-path marker. A durable early base finds a shell-written test. A lost base makes the next Stop record a late base. Both find the test after its next edit. |
| base-late | A shell write precedes the first Stop. The next uninterrupted Stop keeps the original edit in the base (L1). A further change creates one Registration. |
| base-timeout | Cut the temporary and final `.off` marker. The durable marker disables discovery for the session. A lost marker permits a late base and discovery of the next edit. |
| discover-stop, discover-check | Cut the root Stop or CLI check after a shell write. mutagate.mjs#rootGate runs mutagate.mjs#discover. The next Stop repeats a lost Registration once. A committed Registration keeps its generation and mark. |
| copilot-discover | Native SessionStart and agentStop use recorded payloads. A pending found Target schedules an ordinary worker. The row checks the probe, Registration, claim, worker arguments and score. |
| copilot-register | Cut a native test write after discovery. Its event preserves the mark until its ordinary Registration clears it. The original, unmarked native worker still runs. |
| worker-publish | With a zero gate budget, Claude Stop schedules a Worker through mutagate.mjs#schedule. Run the captured `--found` worker in a child process. Cut its Result and state writes. A Result becomes usable at the state commit. |
| worker-clear | Cut the PostToolUse of an unrelated README before the scheduled Worker wakes. mutagate.mjs#recordWrite:"delete t.found" commits the event and mark removal together. mutagate.mjs#main:"marked && !current.discovered" checks the mark when the worker wakes. |
| worker-during | Deliver the README write inside the child’s PIT stand-in. With the mark gone, mutagate.mjs#publish:"(!c.marked || latest.found)" leaves no Result file and mutagate.mjs#runTarget:"!await c.settle()" prevents a retry. The write handler supplies the Result. |

mutagate.mjs#register:"found: found || undefined" sets the mark in the Registration. At each cut, the checker reads the saved mark and generation and counts persistent claims against visible block answers. A Worker uses the captured engine, arguments and session environment.

M4 moves mutagate.mjs#reached ahead of mutagate.mjs#gate:"if (blocked) out.block = text". A busy report write then consumes an invisible round.

## Mutants

Each mutant changes a scratch copy of the engine. M2, M4 and M5 use the named cut. M6 through M11 must fail on an uncut run. A passing row or a different assertion fails the check. M1 and M3 are retired. Their witnesses are in Known gaps.

| Mutant | Change in the copy | Required row and cut | Required assertion text |
| --- | --- | --- | --- |
| M2 | Skip Registration in the Claude twin. | `claude-new-weak`, kill at `lock:recordWrite` | `weak Stop lacked below Result: {}` |
| M4 | Move the report write ahead of the block answer. | `claude-new-weak`, busy at `reached` | `claimed 2, showed 1` |
| M5 | Write the Result after the state commit. | `claude-test-edit-weak`, kill at `publish` | `weak Stop lacked below Result: {}` |
| M6 | Disconnect the Copilot drain. | `copilot-redelivery` | `native write kept the stale outbox entry` |
| M7 | Let a marked Worker publish after a write clears its mark. | `worker-during` | `no publication after the write` |
| M8 | Omit the found mark from discovery Registration. | `discover-stop` | `missing found mark` |
| M9 | Keep the mark on a hooked write. | `worker-clear` | `found mark was not cleared` |
| M10 | Keep the old mark on ordinary Registration. | `copilot-register` | `found mark was not cleared` |
| M11 | Ignore the session’s `.off` marker. | `base-timeout` | `Stop recorded a Session base after the timeout marker` |

## Known gaps

The write-hook rows below have no usable early Session base. A lost first Registration leaves a missing Target and silent Stops. A later write with a new event token can register the test.

- **KNOWN GAP busy-before-Registration.** A busy lock can prevent native Registration or handler startup. In `b3-real-busy` the real lock times out after mutagate.mjs#recordWrite. The Claude twin sees a duplicate and skips Registration.
- **KNOWN GAP kill-after-recordWrite.** Kill the first Claude write after it commits the event. The twin skips the seen test. This is the shipped B3 order formerly injected by M1.
- **KNOWN GAP kill-after-noteEdited.** Kill the native inline write after mutagate.mjs#noteEdited. Stop has no Target and the handler has not started.
- **KNOWN GAP kill-after-repo-path.** Kill the write after mutagate.mjs#markRepo renames the marker. The event exists but Registration has not committed.
- **KNOWN GAP kill-before-event.** A native write cut at a private lock file or temporary state file can also leave no handler or Target. The busy native case formerly injected by M3 is now a baseline witness.

**KNOWN GAP kill-after-claimBlock.** A process can die after mutagate.mjs#claimBlock commits and before the harness gets the answer.
The next Stop still reports the weak test. One block round can be lost. Filesystem state and harness delivery have no shared commit.

## Scope

**SCOPE.** A native Copilot call killed before its first persistent write can leave neither a Registration nor a handler.
The checker counts that cut separately for a new weak test. Git is required for the native and discovery rows. Missing Git prints SKIPPED.
The check covers sequential calls, a single Target, file writes and renames in a writable cache.
The discovery rows run one scheduled worker synchronously in a child process, including one hooked write during its run. Multi-file writes, torn files, arbitrary overlapping processes, cross-process lock recovery and repeated cuts are outside the matrix.
See verify-stop-gate and verify-cache-lock for interleavings. Settle waits are shortened. The real Copilot watchdog timer is outside this check.
Codex, Pi and OpenCode share the write branch. Their envelopes and the unknown harness are outside the matrix.

Run the anchors first when a marker changes. Review covered-file changes since SYNC and rerun the matrix and mutants before updating the baseline.
