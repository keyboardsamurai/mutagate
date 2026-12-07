---
name: verify-hook-atomicity
description: Check recovery after a hook or marked Worker dies or a session lock is busy. Run after changing the Session base, discovery, Registration, publication, delivery or the gate.
---

# Verify hook atomicity

Full integration verification measured at `f49ed7e`, on macOS with Node 22.17.1 and JDK 21.0.2. Coverage sync: `32e2933`; its covered code is identical to the measured revision. All 27 anchors resolve.

The full matrix checks 899 cuts across 31 groups plus the named rows, with 0 failures and 0 skips (310.83 s). All 11 mutants are caught across 22 named rows (8.54 s). The stated recovery limits remain. The covered engine files are unchanged since the prior sync.

After a write hook loses the first Registration of a weak test, the next root Stop can recover it. The paired rows use one candidate that still differs from the Session base and a run that fits before the gate deadline. Stop must register the Target once and return the same block as the uncut write. With less time, the gate can give a pending block first. A busy lock must not consume a block the agent never sees.

In the sweep of cuts, with a usable Session base or Registration, the next uninterrupted root Stop must account for a weak test after a single cut. A pending Target gets a block or warning. After the run, Stop reports its below-threshold score.

## Run

From the repository root with Node 22 or later:

```sh
node .claude/skills/verify-hook-atomicity/check.mjs
node .claude/skills/verify-hook-atomicity/check.mjs --only claude-test-edit-weak
node .claude/skills/verify-hook-atomicity/check.mjs --mutants
node .claude/skills/verify-hook-atomicity/check.mjs --anchors
```

The check drives mutagate.mjs#runHook. It measures the commits and lock acquisitions in each uncut call.
Each replay starts from fresh files. In the exhaustive write-hook sweep, the checker cuts one of the first four calls. The fifth call is an uninterrupted Stop. Each discovery row cuts its named call and runs recovery to completion.
The two Claude write calls run in both orders. Native Copilot uses the actual handler argv and stdin from copilot.cjs#profile.
A second Copilot scenario starts with an outbox entry and exercises copilot.cjs#drain.
Redirect stdout and stderr to keep evidence. The sweep identifies a cut by scenario, call order, call index (zero based), cut type and ordinal. Each paired row names its harness, write boundary and base.

A kill cuts before the call or after each file write, append, rename or successful Session base link under the repo data directory. This includes private lock files, logs, the native probe, and the temporary files and renames of mutagate.mjs#atomic.
Subsequent writes, spawns and the answer of the cut call have no effect on the observed state.
A busy fault fails one private session lock creation in mutagate.mjs#lock. The call can recover and answer.
The b3-real-busy row also drives the five-second lock timeout at the second lock acquisition.
base.cjs#record:"fs.writeFileSync(tmp" writes a private file. The checker traces base.cjs#record:"fs.linkSync(tmp, file)" and forces the fallback at base.cjs#record:"fs.renameSync(tmp, file)" in a separate row. It normalizes the pid and random suffix before matching cut ordinals. A simulated record timeout exercises the marker at mutagate.mjs#baseError:"atomic(baseOff(c)". Each uncut discovery row must reach its listed boundaries in order.
PIT and cargo-mutants have runner stand-ins. The Java mutation survives a missing assertion or changed source. The Rust mutation survives the inline weak test.

## Baseline

Measured at `6129b81` on macOS with Node 22.17.1: default 154.7 s, mutants 5.7 s, anchors under 1 s. No unexpected failure or skip.

| Run | Observed on macOS, Node 22 |
| --- | --- |
| Default, exhaustive sweep | 690 cuts across 25 scenario/order pairs. 544 pass, 132 reproduce known gaps and two cut the native call before it starts. Eleven show the late-base limit L1 and one the durable timeout marker. |
| Default, named write cuts | 22 rows. Ten hold (eight root recoveries and two Claude twin recoveries), nine reproduce known gaps and three show the scope of intermediate completion hooks. One additional real lock timeout reproduces the gap without an early base. |
| Mutants | All eleven fail on their named rows with the expected assertion text. M12 fails on all eleven rows that require root recovery. |
| Anchors | All 27 resolve. |

The drop rows add 125 cuts: 113 pass, 12 retain the known claim-before-delivery gap, with no failure or skip. M13 is caught at the replacement Result.

At `1d36b96`, the diff rows add 209 cuts in six order pairs: 197 pass and 12 retain the known claim-before-delivery gap. The full default run has 899 cuts in 31 pairs plus the named rows, 0 failures and 0 skips (445.1 s). All 11 mutants are caught on every named row (9.9 s); M13 now also runs on the diff replacement.

Rechecked at `95d5d3d` after the diff-scope review repairs: the sweep covers 899 cuts in 31 scenario/order pairs and the named rows, with 0 failures and 0 skips (386.9 s). All 11 mutants are caught on every named row (8.6 s). The repairs add no durable write boundary or new recovery transition.

Rechecked at `e9a3b56` after stored diff descriptors: 899 cuts in 31 pairs plus the named rows, 0 failures or skips (314.4 s). All 11 mutants are caught on every named row (17.6 s). Storing the descriptor uses the existing Result write; no durable boundary changed.

Allow about five minutes for the full check and a few seconds for the mutants.
Use `--only` with a comma-separated list from the table below to replay a scenario.
Exit 1 means an unexpected answer, an unreached fault, a surviving mutant or a broken anchor.
The checker removes its temporary repositories, caches and patched engine copies even when a row fails.

## Coverage at sync commit `32e2933`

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
| claude-mutants-dropped, copilot-mutants-dropped | A below Result is followed by No mutants to test. Cut every write, including the early drop fact at mutagate.mjs#publish:"atomic(c.stateFile, s)" and the replacement Result. The next Stop must still claim the drop once; a claim cut retains the existing kill-after-claimBlock limit. No row has an error Result between the below Result and the drop, so no cut hits the early write of the carried total (`belowMutants`). |
| claude-diff-empty, copilot-diff-empty | Start an early diff session, edit only the test, and cut publication of the known empty Result and the existing state writes. Recovery returns code 0 without a below obligation. |
| claude-diff-mutants-dropped, copilot-diff-mutants-dropped | Start an early diff session with a below Result on a changed production line. Cut the drop fact before replacement and the empty diff Result publication. Recovery must retain the one-time drop block. These use the existing writes; diff adds no durable write boundary. |
| worker-publish | With a zero gate budget, Claude Stop schedules a Worker through mutagate.mjs#schedule. Run the captured `--found` worker in a child process. Cut its Result and state writes. A Result becomes usable at the state commit. |
| worker-clear | Cut the PostToolUse of an unrelated README before the scheduled Worker wakes. mutagate.mjs#recordWrite:"delete t.found" commits the event and mark removal together. mutagate.mjs#main:"marked && !current.discovered" checks the mark when the worker wakes. |
| worker-during | Deliver the README write inside the child’s PIT stand-in. With the mark gone, mutagate.mjs#publish:"(!c.marked || latest.found)" leaves no Result file and mutagate.mjs#runTarget:"!await c.settle()" prevents a retry. The write handler supplies the Result. |

mutagate.mjs#register:"found: found || undefined" sets the mark in the Registration. At each cut, the checker reads the saved mark and generation and counts persistent claims against visible block answers. A Worker uses the captured engine, arguments and session environment.

The paired rows use names of the form `b3-<harness>-<cut>-<base>`. Select `claude` or `copilot` (native), and `early` or `late`. For example, `--only b3-claude-event-early,b3-claude-event-late` runs one pair. An early base comes from SessionStart before the edit. A late base comes from the first root Stop after the edit.

| Cut or row | Early Session base | Late Session base |
| --- | --- | --- |
| `busy` at the Registration lock or `event` after mutagate.mjs#recordWrite | The event survives. The Claude twin sees a duplicate. The native write starts no handler. Root Stop registers the Target and blocks. | Two silent root Stops. |
| `edited` after mutagate.mjs#noteEdited on a Rust inline test | The Edited file survives. The event has yet to commit. Root Stop runs before the Claude twin or after the native write and registers the Target. | Two silent root Stops in the same order. |
| `marker` after mutagate.mjs#markRepo renames `repo-path` | SessionStart normally installs both the base and the marker. Cut SessionStart just after the base link, then cut the write just after the marker rename. Root Stop registers the Target and blocks. | The write installs the marker. Two silent root Stops follow its cut. |
| `b3-claude-edited-twin-early`, `b3-claude-edited-twin-late` | When the Claude twin runs first, it registers the Target and delivers the report. Stop gives the control block. | The twin also recovers with a late base. |

Each root recovery row checks the found mark, the test path, one generation, one run, one block claim and the full Stop answer (exit code, stdout and stderr). A native control checks the spawned handler and the report delivered at the next bash call. The write-time report can be lost even when Stop recovers it. If the run exceeds the gate deadline, the pending block directs the agent to `check --wait`. A Result that finishes after the last Stop can go undelivered.

M4 moves mutagate.mjs#reached ahead of mutagate.mjs#gate:"if (blocked) out.block = text". A busy report write then consumes an invisible round.

## Mutants

Each mutant changes a scratch copy of the engine. M2, M4 and M5 use the named cut. M6 through M11 must fail on an uncut run. M12 must fail at the first root Stop after each named write cut. A passing row or a different assertion fails the check. M13 removes the early state write of the drop fact and of the carried below total before the Result is replaced, and must lose the required block after a cut at `result`. M1 and M3 are retired. Their witnesses are in Known gaps.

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
| M13 | Save the drop fact and the carried below total only after replacing the Result. | `claude-mutants-dropped` and `claude-diff-mutants-dropped`, kill at `result` | `mutant drop lost its block` |
| M12 | Skip discovery in the root gate. | The eight early-base cut rows and the three intermediate-hook rows at the subsequent root Stop. | `root Stop did not register the lost Target` |

## Known gaps

**KNOWN GAP lost-Registration-without-early-base (B3).** A killed write or a busy session lock can leave a test without a Registration. When no other write call registers the test, a first root Stop that records a late Session base includes the changed bytes in that base and stays silent. The next Stop also stays silent. Outside Git there is no base. After two silent Stops, each late-base gap row runs `mutagate run <test> --sync` in the same session. It registers the test and returns exit 1 for the below-threshold Result.

Earlier reports used the cut as the gap ID. The aliases are `busy-before-Registration` (including `b3-real-busy`), `kill-after-recordWrite`, `kill-after-noteEdited`, `kill-after-repo-path` and `kill-before-event`. M1 and M3 previously injected the event-order and native busy cases.

**KNOWN GAP dirty-test-restored-to-HEAD.** In `b3-restored-test`, a named test is dirty at SessionStart. The agent restores its committed bytes. The uncut write registers it and Stop blocks. After a lost Registration, Git lists no change to that test and two root Stops stay silent. The explicit run still registers it.

**KNOWN GAP kill-after-claimBlock.** A process can die after mutagate.mjs#claimBlock commits and before the harness gets the answer.
The next Stop still reports the weak test. One block round can be lost. Filesystem state and harness delivery have no shared commit.

## Scope

**SCOPE.** `b3-SubagentStop`, `b3-TaskCompleted` and `b3-agentStop-subagent` check a missed write with an early Session base. The intermediate call stays silent. The following root Stop registers the Target and gives the control block. Only root Stop (including native Copilot agentStop) and CLI `check` run discovery. A call processes at most 20 candidates. A later call can register the rest. A file outside the candidate set, such as a Git-ignored or excluded test, gets no Registration from discovery.

In the exhaustive sweep, a native Copilot call killed before its first persistent write can leave neither a Registration nor a handler. These rows have no early base.
The checker counts that cut separately for a new weak test. Git is required for the native, discovery and paired Registration rows. Missing Git prints SKIPPED.
The check covers sequential calls, a single Target, file writes and renames in a writable cache.
The discovery rows run one scheduled worker synchronously in a child process, including one hooked write during its run. Multi-file writes, torn files, arbitrary overlapping processes, cross-process lock recovery and repeated cuts other than the early marker setup are outside the matrix.
See verify-stop-gate and verify-cache-lock for interleavings. Settle waits are shortened. The real Copilot watchdog timer is outside this check.
Codex, Pi and OpenCode share the write branch. Their envelopes and the unknown harness are outside the matrix.

Run the anchors first when a marker changes. Review covered-file changes since SYNC and rerun the matrix and mutants before updating the baseline.
