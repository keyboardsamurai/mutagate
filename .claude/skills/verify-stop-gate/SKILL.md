---
name: verify-stop-gate
description: Model-check the mutagate Stop gate and result freshness (runTarget, loadResult, verdict, gate, claimBlock, register and the PostToolUse --mutate handler in scripts/mutagate.mjs; the Claude stop in scripts/harness.cjs; inputFiles in scripts/inputs.cjs) with TLA+/TLC, and replay its findings on the real code. Use before you commit a change to any of these functions, when you review such a change, or when you ask whether edits, background runs and Stop hooks can interleave into a silent stop on a weak test.
---

# Verify the Stop gate

Two promises, checked over every interleaving of edits, the background run and the Stop hook in a TLA+ model of one target:

- **P1 `SilentStopMeansPassOnTheseFiles`.** The agent never stops without a message unless the target has a passing result measured on the tests and the code as they were when the gate answered. Harm: the agent stops on a weak test, and mutagate says nothing.
- **P2 `UsableResultIsOfTheseFiles`.** A result that the gate can use (loadResult returns it) was measured on the tests and the code as they are now. Harm: `status`, `check` and the gate show a score that belongs to other file contents.

Two more checks ride along:

- **P3 `BelowBlocksBeforeStop`.** The agent never stops on a score below the threshold that the gate never blocked it for.
- **P4 `BlocksAreBounded`.** The gate blocks at most `maxRounds` times for one target on a low score, and at most `maxRounds` + 2 times in all: the pending block and the failing-tests block happen once each and use no round (ghost counts `belowBlocks`, `allBlocks`).

`GoalNeverStopsClean` is a goal, not a property: it must break, which shows that the model can reach a clean silent stop, so P1 does not pass only because no stop ever happens.

Tool: TLA+ with the TLC model checker, because the question is about the order of steps among three actors (agent, background run, Stop hook), not about one function's input. `repro.mjs` replays the model paths on the real `scripts/mutagate.mjs` with the runner seam, so each finding is also shown on the code.

## Run

From the repo root:

```sh
node .claude/skills/verify-stop-gate/check.mjs             # about 6 s
node .claude/skills/verify-stop-gate/check.mjs --mutants   # after you change Target.tla: each check must still catch its broken variant
BOUNDS='MaxEdits = 5 MaxStops = 5 MaxRounds = 3' node .claude/skills/verify-stop-gate/check.mjs   # other bounds
```

Needs Java 11+ and `tla2tools.jar` at `~/.cache/tla/tla2tools.jar` or in `TLA2TOOLS`. Pinned: TLC2 Version 2026.10.24.013619 (rev 2ef2af8), sha256 `d15655eeaff4b3f7b3d65c46b838bc0f35d131b2ef4b1e473689b62c98d4726f`; `check.mjs` warns on another jar. Exit 0: every outcome as expected. Exit 1: read the table. Exit 2: no TLC.

Baseline at the sync commit `39c8574`, F1 and F2 fixed (exit 0):

```
revert   SilentStopMeansPassOnTheseFiles  holds   ok
revert   UsableResultIsOfTheseFiles       holds   ok
revert   BelowBlocksBeforeStop            holds   ok
revert   BlocksAreBounded                 holds   ok
revert   GoalNeverStopsClean              broken  ok, goal reached
noRevert SilentStopMeansPassOnTheseFiles  holds   ok
noRevert UsableResultIsOfTheseFiles       holds   ok
noRevert BelowBlocksBeforeStop            holds   ok
noRevert BlocksAreBounded                 holds   ok
noRevert GoalNeverStopsClean              broken  ok, goal reached
real-code replays: 5 "holds" tests pass
```

`revert` lets an edit restore bytes that an earlier fingerprint saw; `noRevert` makes each edit new bytes. Before the F1 fix, P1 and P2 broke under `revert`; mutant 6 puts that code back and must break them.

Read every TLC result with the pstack `/statechart` skill: it tells each violation as its shortest path in plain words and shows which violations a change fixes; on a pass it draws how the target moves between states. Its inputs are here: `Target.tla`, `Target.cfg` (the `revert` configuration, smaller bounds) and `Target.map.mjs` (the labels in this repo's words). Expected broken there: `GoalNeverStopsClean` only.

## Known findings (not fixed at the sync commit)

None.

## Fixed

- **F1.** Fixed in `7d3b733`. A run whose files changed and changed back before it ended published a result of the other bytes as current (P1, P2; the agent alone could do it by undoing an edit during the background run). Now `runTarget` also takes the stat keys of every fingerprinted file before the first fingerprint and after the second (mutagate.mjs:499, 537; `stamp` inputs.cjs:24) and publishes only when they are the same (mutagate.mjs:540); model: `edits` copied to `run.stamp` in `StartRun` and `RunStartsOver`, checked in `Fresh`; repro "holds (P1, P2, F1 fixed)", both variants.
- **F2.** Fixed in `4b9a140`. The one-time pending and failing-tests blocks used the rounds, so a low score never blocked (P3). Now `claimBlock` checks only the flag for a one-time block and counts only below blocks in `t.blocks` (mutagate.mjs:605-607); repro "holds (P3, F2 fixed)".

## Coverage at sync commit `39c8574`

Move this commit forward (here and `SYNC` in `check.mjs`) only after you confirmed that the model describes the code at the new commit.

| Code at `39c8574` | Model |
| --- | --- |
| `fingerprint` mutagate.mjs:246-248, `inputFiles` inputs.cjs:102 | `content`: one value for every byte that the fingerprint hashes |
| `stamp` mutagate.mjs:250, inputs.cjs:24 (stat keys of the same files) | `edits`: raised by every write (`WriteTest`, `EditTarget`, `OutsideEdit`), also one that restores the bytes |
| `register` mutagate.mjs:289-324 | `WriteTest` (same tests keep the generation); a new `--target` choice of a Target whose Runner reads it (`readsChoice`, 303, 315) raises the generation like new tests, a CLI step, not modeled; an explicit `--target` keeps the Registration of a file with inline tests with itself and removes it only when its own Target has other tests and a usable Result with no mutant (299, 304-307): it changes another target, not modeled; a choice of another file also registers a file with its own tests with itself when that Registration is new (`own` of `resolveTargets` 235-236, 308-312), and leaves one that exists as it is: another target, not modeled |
| `handleHook` PostToolUse mutagate.mjs:690-772: generation bump 708-711, `--mutate` settle and loop 739-767 | `EditTarget`, `WriteTest`, `queued`, `HandlerStarts`, `HandlerSkips`, `HandlerGivesUp`, `HandlerPublishes` |
| `runTarget` mutagate.mjs:487-559: lock 488, cached 491-493, attempts 494-500 (stat keys, then fingerprint 499-500), runner 514-517, clipped kill 523-524, attempts count 533, publish check 537-550 (fingerprint, then stat keys 537; generation, fingerprint and stat keys 540) | `StartRun`, `RunnerMeasures`, `Fresh`, `RunStartsOver`, `NewResult`, `Published`, `GateRunClipped` (`run.stamp`) |
| `retryable` 561, `loadResult` 563-571, `verdict` 576-581 (an unscored Result with no mutant of a file that chose another Target passes, `elsewhere` 575, with a text that names the choice, 577, 580: unscored, not modeled) | `Retryable`, `Usable`, `Kind`, `Obligation` |
| `claimBlock` mutagate.mjs:601-611: one-time flag or round guard 603, flag or round count 606-607 | `Claims`, `Decide`'s `blocks` |
| `gate` mutagate.mjs:615-667: wait loop 627-634, retry loop 637-645, decision 649-660 | `AskStop`, `GateWaitEnds`, `GateSeesResult`, `GateStartsRun`, `GateOutOfTime`, `GateStopsTrying`, `GateFindsBusy`, `GateRunPublishes`, `GateRunGivesUp`, `Decide` |
| Claude `stop` and `write`, harness.cjs:32-35 | `Decide`'s `stop`: block, warning, or nothing |
| `DEFAULTS.maxRounds` mutagate.mjs:18 | `MaxRounds = 2` |

`check.mjs` prints each hunk of `scripts/mutagate.mjs`, `scripts/harness.cjs` and `scripts/inputs.cjs` that changed since the sync commit. A hunk inside a row above needs a model review; a hunk elsewhere does not. The comments in `Target.tla` cite these lines.

## Scope

Verified: every interleaving of the actions in `Target.tla` with at most 5 file edits and 5 Stop calls, `maxRounds` 2, one primary target, mode `gate`, a Claude Code session. About 670,000 distinct states under `noRevert` and 500,000 under `revert`. A wait may end at any time and the gate deadline may kill any run, so time is free choice.

Assumptions; the result says nothing when one is false:

- The fingerprint covers every byte the runner reads (`inputFiles`). A runner that reads a file outside it is not modeled.
- Every write to a fingerprinted file changes its stat key (size, mtime, ctime, inode). Ceiling: a filesystem whose timestamps are too coarse to see an edit and its undo, and a tool that restores the timestamps; there an edit and its undo during a run can again publish the result of the other bytes (F1).
- No runner writes a fingerprinted file during a normal run; one that does would never publish (the target stays pending).
- A file with inline tests that is its own test (Rust): the write that registers it is `WriteTest`; each later write to it is one `EditTarget` and registers nothing (mutagate.mjs:718-723).
- The newest `--mutate` handler is the only one that matters (`queued` is one flag; older handlers yield in `settle`).
- These code spans are one step each: the gate's final verdict and its answer (mutagate.mjs:636 to 655; an edit in between counts as after the answer); the second fingerprint, the stat keys and the state write (537 to 550); the lock, the stat keys and the first fingerprint (488 to 500). The runner reads all files at one instant (`RunnerMeasures`); a split read changes nothing, because any write between the two stat keys stops the publish.
- When the gate waits in `lock()` for a background run and then takes its cached result (491-493), the model shows it as the gate staying in its wait until `HandlerPublishes`, then `GateSeesResult`.
- After the gate's second run, the code decides on the verdict of the returned result; the model re-reads it. Only the one-time flag of a non-pass block can differ; a silent stop cannot.

Not modeled: `unscored` results (a final "no mutants to test" lets the agent stop with no message by design, README exit codes), deleted tests, waivers, secondary targets (the gate skips them by design), a target whose file is gone (the gate removes it), a target whose language has no Language profile (a target of a newer mutagate in the same session state: the gate skips it with no message and keeps it for the gate of that mutagate), `advise` mode, the Copilot `agentStop` streak and outbox, the Codex, OpenCode and Pi profiles, and more than one target or session.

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
