---
name: verify-stop-gate
description: Model-check the mutagate Stop gate and result freshness (runTarget, loadResult, verdict, gate, claimBlock, register, rootGate, discover and the PostToolUse --mutate handler in scripts/mutagate.mjs; the Claude stop in scripts/harness.cjs; inputFiles in scripts/inputs.cjs; changed in scripts/base.cjs) with TLA+/TLC, and replay its findings on the real code. Use before you commit a change to any of these functions, when you review such a change, or when you ask whether edits, shell writes, background runs and Stop hooks can interleave into a silent stop on a weak test.
---

# Verify the Stop gate

Two promises, checked over every interleaving of edits, shell writes, the background run and the Stop hook in a TLA+ model of one target:

- **P1 `SilentStopMeansPassOnTheseFiles`.** After the agent wrote a test, with an edit tool or with a shell command that no hook sees, it never stops without a message unless the target has a passing result measured on the tests and the code as they were when the gate answered. Harm: the agent stops on a weak test, and mutagate says nothing.
- **P2 `UsableResultIsOfTheseFiles`.** A result that the gate can use (loadResult returns it) was measured on the tests and the code as they are now. Harm: `status`, `check` and the gate show a score that belongs to other file contents.

Three more checks ride along:

- **P3 `BelowBlocksBeforeStop`.** The agent never stops on a score below the threshold that the gate never blocked it for.
- **P4 `BlocksAreBounded`.** The gate blocks at most `maxRounds` times for one target on a low score, and at most `maxRounds` + 2 times in all: the pending block and the failing-tests block happen once each and use no round (ghost counts `belowBlocks`, `allBlocks`).
- **P5 `WorkerOnlyWithMark`.** A worker that the root Stop started for a target with the found mark never starts a run, and never publishes, after a hooked write (PostToolUse), also one of a file outside the target: the `--mutate` handler of that write runs it and sends the survivors. Harm: the worker publishes first, the handler finds a fresh Result, and the agent gets no survivors. Ghosts: `run.marked` (the worker had the mark when its attempt started) and `result.late` (a worker published it with no mark).

`SilentStopMeansPassOrBaseLimit` is P1 with the one exception of the stated limit L1 (below). It is checked where P1 breaks by design.

`GoalNeverStopsClean` is a goal, not a property: it must break, which shows that the model can reach a clean silent stop, so P1 does not pass only because no stop ever happens.

Tool: TLA+ with the TLC model checker, because the question is about the order of steps among three actors (agent, background run, Stop hook), not about one function's input. `repro.mjs` replays the model paths on the real `scripts/mutagate.mjs` with the runner seam, so each finding is also shown on the code.

## Run

From the repo root:

```sh
node .claude/skills/verify-stop-gate/check.mjs             # about 45 s
node .claude/skills/verify-stop-gate/check.mjs --mutants   # about 46 s; after you change Target.tla: each check must still catch its broken variant
BOUNDS='MaxEdits = 5 MaxStops = 5 MaxRounds = 3' node .claude/skills/verify-stop-gate/check.mjs   # other bounds
```

Needs Java 11+ and `tla2tools.jar` at `~/.cache/tla/tla2tools.jar` or in `TLA2TOOLS`. Pinned: TLC2 Version 2026.10.24.013619 (rev 2ef2af8), sha256 `d15655eeaff4b3f7b3d65c46b838bc0f35d131b2ef4b1e473689b62c98d4726f`; `check.mjs` warns on another jar. Exit 0: every outcome as expected. Exit 1: read the table. Exit 2: no TLC.

Baseline at the sync commit `f6b2eac`, F1 and F2 fixed (exit 0):

```
revert   SilentStopMeansPassOnTheseFiles  holds   ok
revert   UsableResultIsOfTheseFiles       holds   ok
revert   BelowBlocksBeforeStop            holds   ok
revert   BlocksAreBounded                 holds   ok
revert   WorkerOnlyWithMark               holds   ok
revert   GoalNeverStopsClean              broken  ok, goal reached
noRevert SilentStopMeansPassOnTheseFiles  holds   ok
noRevert UsableResultIsOfTheseFiles       holds   ok
noRevert BelowBlocksBeforeStop            holds   ok
noRevert BlocksAreBounded                 holds   ok
noRevert WorkerOnlyWithMark               holds   ok
noRevert GoalNeverStopsClean              broken  ok, goal reached
lateBase SilentStopMeansPassOnTheseFiles  broken  ok, stated limit L1
lateBase SilentStopMeansPassOrBaseLimit   holds   ok
lateBase BelowBlocksBeforeStop            holds   ok
lateBase WorkerOnlyWithMark               holds   ok
real-code replays: 6 "holds" tests and 1 "limit" test pass
```

`revert` lets an edit restore bytes that an earlier fingerprint saw; `noRevert` makes each edit new bytes. Before the F1 fix, P1 and P2 broke under `revert`; mutant 6 puts that code back and must break them. In both, SessionStart wrote the Session base. `lateBase` is `revert` with no base at the start: the first Stop records it, or there is never one. Mutant 7 (the root Stop does not look) must break P1, and mutant 8 (a Stop does not record a missing base) must break `SilentStopMeansPassOrBaseLimit`. Mutants 9 to 13 (a hooked write of the target file keeps the mark; the worker runs with no mark; the worker run starts its second attempt after a hooked write; the worker run publishes with no mark; a hooked write of a file outside the target keeps the mark) must break P5.

Read every TLC result with the pstack `/statechart` skill: it tells each violation as its shortest path in plain words and shows which violations a change fixes; on a pass it draws how the target moves between states. Its inputs are here: `Target.tla`, `Target.cfg` (the `revert` configuration, smaller bounds) and `Target.map.mjs` (the labels in this repo's words). Expected broken there: `GoalNeverStopsClean` only.

## Known findings (not fixed at the sync commit)

None.

## Stated limits

- **L1** (ADR-0029). With no Session base there is no scan. The first Stop (also `check`) records the base and registers nothing (mutagate.mjs:303-304), so the agent can stop with no message on a test that no hook saw and that was there before that call. Such a test counts again when its bytes change. With no Git repo, or a Git error, there is never a base and no scan (fails open, traced). P1 breaks in `lateBase` only on this path; `SilentStopMeansPassOrBaseLimit` holds; repro "limit (L1)" shows it on the code. A base exists when SessionStart ran in a Git repo; it is missing after CLI-only use, hooks installed during the session, or an OpenCode resume.

## Fixed

- **F1.** Fixed in `7d3b733`. A run whose files changed and changed back before it ended published a result of the other bytes as current (P1, P2; the agent alone could do it by undoing an edit during the background run). Now `runTarget` also takes the stat keys of every fingerprinted file before the first fingerprint and after the second (mutagate.mjs:555, 593; `stamp` inputs.cjs:24) and publishes only when they are the same (mutagate.mjs:596); model: `edits` copied to `run.stamp` in `StartRun` and `RunStartsOver`, checked in `Fresh`; repro "holds (P1, P2, F1 fixed)", both variants.
- **F2.** Fixed in `4b9a140`. The one-time pending and failing-tests blocks used the rounds, so a low score never blocked (P3). Now `claimBlock` checks only the flag for a one-time block and counts only below blocks in `t.blocks` (mutagate.mjs:661-663); repro "holds (P3, F2 fixed)".

## Coverage at sync commit `f6b2eac`

Move this commit forward (here and `SYNC` in `check.mjs`) only after you confirmed that the model describes the code at the new commit.

| Code at `f6b2eac` | Model |
| --- | --- |
| `fingerprint` mutagate.mjs:247-249, `inputFiles` inputs.cjs:102 | `content`: one value for every byte that the fingerprint hashes |
| `stamp` mutagate.mjs:251, inputs.cjs:24 (stat keys of the same files) | `edits`: raised by every write (`WriteTest`, `EditTarget`, `OutsideEdit`), also one that restores the bytes |
| `register` mutagate.mjs:334-369 | `WriteTest` and `AskStop`'s Registration (same tests keep the generation); a new `--target` choice of a Target whose Runner reads it (`readsChoice`, 348, 360) raises the generation like new tests, a CLI step, not modeled; an explicit `--target` keeps the Registration of a file with inline tests with itself and removes it only when its own Target has other tests and a usable Result with no mutant (344, 349-352): it changes another target, not modeled; a choice of another file also registers a file with its own tests with itself when that Registration is new (`own` of `resolveTargets` 236-237, 353-357), and leaves one that exists as it is: another target, not modeled; the found mark: set when `discover` registers, cleared by any other Registration (364) and by each hooked write that has a `--mutate` handler (764) |
| `handleHook` PostToolUse mutagate.mjs:747-833: found mark cleared 764 (the first call of a profile with the base `rerun`, harness.cjs:29, or a `--mutate` handler; the `unknown` profile keeps it: not modeled), generation bump 765-775, `--mutate` settle and loop 800-828 | `EditTarget`, `WriteTest`, `OtherWrite` (a file outside the target's inputs), `queued`, `HandlerStarts`, `HandlerSkips`, `HandlerGivesUp`, `HandlerPublishes` |
| `worker` mutagate.mjs:1024-1037: the verdict and the found mark (`--found`) before each run 1034, `marked` and the `settle` of the mark before the second attempt 1035; `schedule` 646-648 | `worker`, `WorkerStarts`, `WorkerQuits`, `RunStartsOver` (`run.by = "worker"`), `Publishable`, `HandlerPublishes`, `HandlerGivesUp` |
| `runTarget` mutagate.mjs:543-615: lock 544, cached 547-549, attempts 550-556 (stat keys, then fingerprint 555-556), runner 570-573, clipped kill 579-580, attempts count 589, publish check 593-606 (fingerprint, then stat keys 593; generation, fingerprint and stat keys, and for a worker of the mark (`marked`) the mark, 596) | `StartRun`, `RunnerMeasures`, `Fresh`, `Publishable`, `RunStartsOver`, `NewResult`, `Published`, `GateRunClipped` (`run.stamp`) |
| `retryable` 617, `loadResult` 619-627, `verdict` 632-637 (an unscored Result with no mutant of a file that chose another Target passes, `elsewhere` 631, with a text that names the choice, 633, 636: unscored, not modeled) | `Retryable`, `Usable`, `Kind`, `Obligation` |
| `claimBlock` mutagate.mjs:657-667: one-time flag or round guard 659, flag or round count 662-663 | `Claims`, `Decide`'s `blocks` |
| `gate` mutagate.mjs:671-723: wait loop 683-690, retry loop 693-701, a worker for a pending target that no run holds (`schedulePending`, 705; under `rootGate` of a Claude, Codex, OpenCode or Pi Stop only for a target with the found mark), decision 711-716 | `AskStop`, `GateWaitEnds`, `GateSeesResult`, `GateStartsRun`, `GateOutOfTime`, `GateStopsTrying`, `GateFindsBusy`, `GateRunPublishes`, `GateRunGivesUp`, `Decide` |
| Claude `stop` and `write`, harness.cjs:33-36: only the root Stop calls `rootGate` (33) | `AskStop`, `Decide`'s `stop`: block, warning, or nothing |
| `rootGate` mutagate.mjs:329-333, `discover` 302-324: a missing base is recorded and nothing registered 303-304, tests changed in the session with no Registration 306-317, `register` 318; `sessionBase` 296-299 (SessionStart 740); `record` base.cjs:52-68, `changed` base.cjs:98-108 (SHA-1 compare 103; when R is not the base commit, only the files that also differ from it, `refs` 73-78 and `differ` 83-93, not modeled), the Repo file list filter mutagate.mjs:312-316; a symlink is compared by its real path, one out of the repo is skipped (311, 313); a test with the unresolved hint is tried again, after the others, oldest hint first (307-308, 310, 315), and the hint of more names only tests with no hint (320); one `git diff` for the files with inline tests (`manyHunks` 412-422, 314-315); a hook gate gets `schedulePending` `'found'`, the Copilot `agentStop` its own `true` (330) | `ShellWriteTest`, `AskStop` (`base`, `test`, `ChangedInSession`), `BaseLimit` |
| `DEFAULTS.maxRounds` mutagate.mjs:18 | `MaxRounds = 2` |

`check.mjs` prints each hunk of `scripts/mutagate.mjs`, `scripts/harness.cjs`, `scripts/inputs.cjs` and `scripts/base.cjs` that changed since the sync commit. A hunk inside a row above needs a model review; a hunk elsewhere does not. The comments in `Target.tla` cite these lines.

## Scope

Verified: every interleaving of the actions in `Target.tla` with at most 5 file writes (edit tool or shell) and 5 Stop calls, `maxRounds` 2, one primary target, mode `gate`, a Claude Code session. About 1,370,000 distinct states under `noRevert`, 960,000 under `revert` and 1,300,000 under `lateBase`. A wait may end at any time and the gate deadline may kill any run, so time is free choice.

Assumptions; the result says nothing when one is false:

- The fingerprint covers every byte the runner reads (`inputFiles`). A runner that reads a file outside it is not modeled.
- Every write to a fingerprinted file changes its stat key (size, mtime, ctime, inode). Ceiling: a filesystem whose timestamps are too coarse to see an edit and its undo, and a tool that restores the timestamps; there an edit and its undo during a run can again publish the result of the other bytes (F1).
- No runner writes a fingerprinted file during a normal run; one that does would never publish (the target stays pending).
- A file with inline tests that is its own test (Rust): the write that registers it is `WriteTest`; each later write to it is one `EditTarget` and registers nothing (mutagate.mjs:779-784).
- The scan sees what Git shows against R (base.cjs:70-108); when R is not the base commit, only the files that also differ from it (`differ` 83-93). It does not see a test that Git ignores or that the Repo file list drops (mutagate.mjs:312-316), or a test committed before a rebase, a reset or a switch to a branch without the base commit in the session (R is then HEAD).
- `discover` and the gate's first look are one step (`AskStop`): a write between the Registration and the gate's fingerprint is the same as a write during the gate's wait.
- One test file. The cap of 20 Registrations a call is not modeled: the tests over it give a hint line, so that Stop is not silent, and the next Stop registers them. A test with the unresolved hint (ADR-0010) has no Registration and is tried again at each Stop, after the tests that have no hint, oldest hint first (mutagate.mjs:310, 315), so that it registers when its Target exists; the model has no unresolved test (see Not modeled). A symlinked test is the test at its real path; a symlink out of the repo is not a test.
- The worker that a hook gate starts for a pending target with the found mark that no run holds (`schedulePending` `'found'`, mutagate.mjs:330, 705) is `worker`, set in `Decide`. It runs the target once (`WorkerStarts`); the code calls `runTarget` at most twice (mutagate.mjs:1028-1035), each time only while the target is pending and has the mark: not modeled. Its run publishes and gives up as a handler run, but publishes only while the mark is there (`Publishable`, 596); its second attempt needs the mark (the `settle` of 1035). A target with no mark gets no worker: the `--mutate` handler of the hooked write that cleared the mark runs it and sends the survivors (P5; the delivery itself: `test/base.test.mjs`). The Copilot `agentStop` starts a worker with no `--found` for each pending target: not modeled.
- A hooked write is one step: the tool writes the file, then its first hook call clears the mark. A run of a worker that ends between the two sees the new bytes and starts its second attempt; that attempt publishes nothing, as the hook clears the mark before it ends (a mutation run takes longer than the start of a hook). Seen once in 13 real PIT runs with the write during the run: one more stale run, one delivery.
- `OtherWrite` writes a file that is not an input of the target (inputs.cjs:102): no generation, no new bytes and no new stat keys; it clears the mark and wakes the `--mutate` handler.
- The newest `--mutate` handler is the only one that matters (`queued` is one flag; older handlers yield in `settle`).
- These code spans are one step each: the gate's final verdict and its answer (mutagate.mjs:692 to 711; an edit in between counts as after the answer); the second fingerprint, the stat keys and the state write (593 to 606); the lock, the stat keys and the first fingerprint (544 to 556). The runner reads all files at one instant (`RunnerMeasures`); a split read changes nothing, because any write between the two stat keys stops the publish.
- When the gate waits in `lock()` for a background run and then takes its cached result (547-549), the model shows it as the gate staying in its wait until `HandlerPublishes`, then `GateSeesResult`.
- After the gate's second run, the code decides on the verdict of the returned result; the model re-reads it. Only the one-time flag of a non-pass block can differ; a silent stop cannot.

Not modeled: `unscored` results (a final "no mutants to test" lets the agent stop with no message by design, README exit codes), deleted tests, waivers, secondary targets (the gate skips them by design), a target whose file is gone (the gate removes it), a target whose language has no Language profile (a target of a newer mutagate in the same session state: the gate skips it with no message and keeps it for the gate of that mutagate), `advise` mode, a test that resolves to no Target or to more than one (a hint, ADR-0010), a base over the cap of 1,000 dirty files (the scan registers no file that the base cannot compare; fails open, traced), SubagentStop and TaskCompleted (no scan, by design), `check` and the Copilot `agentStop` (the same `rootGate`; the Copilot `agentStop` starts a worker for each pending target), the Copilot `agentStop` streak and outbox, the Codex, OpenCode and Pi profiles (as Claude), the `unknown` profile (no `--mutate` handler: a hooked write keeps the mark, and the worker runs as after a shell write), and more than one target or session.

## Tell a real bug from a modeling error

1. Read the counterexample with `/statechart`, or open `tlc.out` from the path that `check.mjs` prints.
2. For each step, open the code line that the action's comment cites at the current commit. When the code cannot take the step (a guard, a lock or an order that the model lacks), the model is wrong: fix the action, cite the line, rerun with `--mutants`.
3. When the code can take every step, replay the path in `repro.mjs` with the fixture, `write` (PostToolUse) and a runner seam that changes files between reads, like the F1 tests. When the replay shows the bad stop, it is a real bug: report it with the steps in the code's words, add a `finding` test and a `CHECKS` entry with a new id (`F3`), and add it to Known findings. Never weaken a property or the model to make it pass, and change product code only when the user asks.

## When a change is intended

1. Read the hunks that `check.mjs` prints and find their rows in Coverage.
2. Change the model actions in those rows to match the new code. Update the line citations in `Target.tla` and in this file.
3. Run `check.mjs --mutants`. When a mutant no longer applies, rewrite its model text in `MUTANTS` so it breaks the same guard.
4. When a finding is fixed, the table shows `NOT BROKEN` and its `finding` test in `repro.mjs` fails. Set its `CHECKS` entries to `holds`, turn the test into a `holds` test with the fixed outcome, and move the finding from Known findings to a one-line "Fixed in <commit>" note.
5. When the code adds a state that a property depends on (a new result status, a new block reason, a new actor), add it to the model before you trust a pass.
6. Move the sync commit (this file and `SYNC` in `check.mjs`) to the new commit.
