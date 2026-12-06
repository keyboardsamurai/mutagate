---
name: verify-stop-gate
description: Model-check the mutagate Stop gate, Target lifecycle, Session base, marked workers, async rerun and Copilot agentStop and outbox. Run after changing these paths or their Fingerprint inputs.
---

# Verify the Stop gate

One bounded TLA+ model checks the gate at the instant it answers and checks each Result as files change.

- **P1 `SilentStopMeansPassOnTheseFiles`.** At a silent Stop, every test written in the session must have a passing Result measured on the bytes at the answer. This includes a test written by a shell command before discovery. L1 is the missing-base exception.
- **P2 `UsableResultIsOfTheseFiles`.** A result that the gate can use (loadResult returns it) was measured on the tests and the code as they are now. Harm: `status`, `check` and the gate show a score that belongs to other file contents.
- **P3 `BelowBlocksBeforeStop`.** When the gate judges a Target below threshold, the Target has at least one block claim from Stop or an adapted wake before the gate allows with a warning. A Copilot streak limit permits a warning.
- **P4 `BlocksAreBounded`.** The gate and adapted async wakes together claim at most `maxRounds` times for one target on a low score, and at most `maxRounds` + 2 times in all: the pending block and the failing-tests block happen once each and use no round (ghost counts `belowBlocks`, `allBlocks`).
- **P5 `DrainSendsNoReplacedReport`.** Delivery under the state lock can send only a report whose run still supplies the Result.
- **P6 `StreakBounded`.** The observed number of consecutive native blocks stays at or below the cap.
- **P7 `WorkerOnlyWithMark`.** A hooked write clears the found marks on registered Targets. A marked worker needs the mark at the start of each attempt and at publication. The `marked` and `late` ghosts record those events.

The clean-Stop goal requires a pass on the last Target. TLC checks goals and expected counterexamples separately from the grouped safety properties. The skill replays the witnesses against the engine in `repro.mjs`.

## Run

From the repo root:

```sh
node .claude/skills/verify-stop-gate/check.mjs             # six default configurations
node .claude/skills/verify-stop-gate/check.mjs --mutants   # after you change Target.tla: each check must still catch its broken variant
node .claude/skills/verify-stop-gate/check.mjs --combined   # also check marked workers with two Targets
ONLY=two,copilot node .claude/skills/verify-stop-gate/check.mjs
ONLY=two TWO_BOUNDS='MaxEdits = 3 MaxStops = 3 MaxRounds = 2' node .claude/skills/verify-stop-gate/check.mjs
BOUNDS='MaxEdits = 5 MaxStops = 5 MaxRounds = 3' node .claude/skills/verify-stop-gate/check.mjs   # other bounds
```

Needs Java 11+ and `tla2tools.jar` at `~/.cache/tla/tla2tools.jar` or in `TLA2TOOLS`. Pinned: TLC2 Version 2026.10.24.013619 (rev 2ef2af8), sha256 `d15655eeaff4b3f7b3d65c46b838bc0f35d131b2ef4b1e473689b62c98d4726f`; `check.mjs` warns on another jar. Exit 0: every outcome as expected. Exit 1: read the table. Exit 2: no TLC.

| Configuration | Targets | Input edits / Stops | Properties that hold | Expected P1 counterexample | Distinct safety states | Time |
| --- | ---: | --- | --- | --- | ---: | ---: |
| revert | 1 | 5 / 5 | P1–P4, P7 | — | 1,201,601 | 37.1 s |
| noRevert | 1 | 5 / 5 | P1–P4, P7 | — | 1,723,964 | 51.8 s |
| lateBase | 1 | 5 / 5 | P1 with L1, P2–P4, P7 | L1 | 1,639,684 | 47.8 s |
| two | 2 | 3 / 2 | P1–P4 | — | 776,870 | 32.3 s |
| copilot | 1 | 2 / 3 | P1–P6 | — | 1,094,710 | 30.3 s |
| adapted | 1 | 3 / 3 | P1–P4, P7 | — | 90,649 | 3.1 s |
| combined (opt-in) | 2 | 3 / 2 | P1–P4, P7 | — | 4,445,610 | 215.0 s |

Adding the combined check would exceed the 210-second budget for the default run. Each configuration reaches a clean Stop. Copilot also reaches a streak-limit warning, a delivery and an ordinary worker run. `revert` and `lateBase` permit a write to restore earlier bytes. All other configurations give each edit new bytes. `BOUNDS` sets the bounds for the three single-Target discovery configurations, `TWO_BOUNDS` for both pair configurations and `COPILOT_BOUNDS` for native Copilot. `ONLY=combined` runs the combined check alone.

M1–M6 change freshness and block guards, including F1 and F2. M7 removes the final pass and brings back F3. M8–M12 change Copilot delivery, streak, watchdog or scheduling. M13 changes the block on a newly low score in the final pass. M14 changes the generation check in drain. M15–M21 disable discovery, base recording, mark clearing on a Target edit, the worker’s initial check, its retry check, its publication check and mark clearing on an unrelated write, respectively. M22 bypasses the wake cap and M23 omits its shared round increment. `--mutants` lists each expected property outcome and the TLC trace directory.

Read every TLC result with the pstack `/statechart` skill: it tells each violation as its shortest path in plain words and shows which violations a change fixes; on a pass it draws how the target moves between states. Its inputs are here: `Target.tla`, `Target.cfg` (the `revert` configuration, smaller bounds) and `Target.map.mjs` (the labels in this repo's words). Expected broken there: `GoalNeverStopsClean` only.

## Known gaps and limits

**KNOWN GAP kill-after-claimBlock.** A process killed after mutagate.mjs#claimBlock commits can consume a round before the harness receives the block. The hook-atomicity skill replays those cuts.

**Stated limit L1.** With no Session base, the first root Stop records the current test bytes and can allow silently. Outside Git or after a persistent Git failure, a base may never exist. `SilentStopMeansPassOrBaseLimit` permits only an unregistered shell test at the bytes recorded by the first Stop, or one in a session that never obtains a base. The L1 replay also checks that changing those bytes makes the next Stop block.

## Fixed

- **F1.** Fixed in `7d3b733`. A run whose files changed and changed back before it ended published a result of the other bytes as current (P1, P2; the agent alone could do it by undoing an edit during the background run). Now `runTarget` also takes the stat keys of every fingerprinted file before the first fingerprint and after the second (mutagate.mjs#runTarget:"seen = stamp", mutagate.mjs#publish:"unwritten"; `stamp` inputs.cjs#stamp) and publishes only when they are the same (mutagate.mjs#publish:"now === fp && unwritten"); model: `edits` copied to `run.stamp` in `StartRun` and `RunStartsOver`, checked in `Fresh`; repro "holds (P1, P2, F1 fixed)", both variants.
- **F2.** Fixed in `4b9a140`. The one-time pending and failing-tests blocks used the rounds, so a low score never blocked (P3). Now `claimBlock` checks only the flag for a one-time block and counts only below blocks in `t.blocks` (mutagate.mjs#claimBlock:"once ? t[once] : t.blocks >= c.config.maxRounds", mutagate.mjs#claimBlock:"t.blocks++"); repro "holds (P3, F2 fixed)".
- **F3.** Fixed in `bdfd14f`. After a wait or run, the gate rechecks passing Targets before allowing completion. A changed pass goes through the same gate rules. The replays cover the gate deadline, an in-flight wait and an edit during a recheck. They count reads of unchanged passes and check run identity, Waiver edits, a pass with no mutants to test and the Copilot block count.
- **F4.** A retry published a pass while Copilot drain waited for the state lock. Drain sent the older error and set the Delivered report again. The replay holds only the drain waiter. The retry commits through the real publish path. Mutant 8 trusts the old snapshot. Mutant 14 omits the generation check. Queue-order replays require delivery of the current error exactly once. A replay uses the same start time in two generations during queue, drain and CLI report delivery.

## Coverage at sync commit `7dd9cd0`

Move this commit forward (here and `SYNC` in `check.mjs`) only after you confirmed that the model describes the code at the new commit.

| Code at `7dd9cd0` | Model |
| --- | --- |
| `fingerprint` mutagate.mjs#fingerprint, `inputFiles` inputs.cjs#inputFiles | `content`: one value for every byte that the fingerprint hashes |
| `stamp` mutagate.mjs#stamp, inputs.cjs#stamp (stat keys of the same files) | `edits`: raised by every write (`WriteTest`, `ShellWriteTest`, `EditTarget`, `OutsideEdit`), also one that restores the bytes |
| `register` mutagate.mjs#register, `newTarget` mutagate.mjs#newTarget | `WriteTest` (same tests keep the generation); a new `--target` choice of a Target whose Runner reads it (`readsChoice`, mutagate.mjs#register:"readsChoice") raises the generation like new tests, a CLI step, not modeled; an explicit `--target` keeps the Registration of a file with inline tests with itself and removes it only when its own Target has other tests and a usable Result with no mutant (mutagate.mjs#unregisterSelf, mutagate.mjs#register:"unself"): it changes another target, not modeled; a choice of another file also registers a file with its own tests with itself when that Registration is new (`own` of mutagate.mjs#resolveTargets tries without a choice first, then with the file as its own choice, mutagate.mjs#ownStays), and leaves one that exists as it is: another target, not modeled |
| mutagate.mjs#handleHook:"sessionBase(c)", mutagate.mjs#sessionBase, base.cjs#load, base.cjs#record, base.cjs#refs, base.cjs#differ, base.cjs#changed, base.cjs#sha1 | `base.at` and `base.test` store the recording time and unregistered test bytes. `ChangedInSession` compares them. |
| harness.cjs#stop, mutagate.mjs#rootGate, mutagate.mjs#discover:"inList(f)", mutagate.mjs#discover:"real = f", mutagate.mjs#sessionFacts, mutagate.mjs#discover:"warned.get(a)", mutagate.mjs#discover:"await register", mutagate.mjs#discover:"found.slice(20)" | `AskStop` scans once and enters the gate with the newly registered Targets. Scope gives the file selection and cap. |
| mutagate.mjs#sessionRef, mutagate.mjs#manyHunks, mutagate.mjs#testsChanged, mutagate.mjs#ownWrite, mutagate.mjs#alsoOwn | The inline test filter uses the Session base reference. Each modeled test resolves to one Target. |
| mutagate.mjs#register:"found: found", mutagate.mjs#bump, mutagate.mjs#recordWrite:"delete t.found", harness.cjs#rerun | Discovery sets `found` without queuing a handler. `WriteTest`, `EditTarget` and `OtherWrite` clear the marks before the handler scan. |
| mutagate.mjs#schedule, mutagate.mjs#main:"args.found", mutagate.mjs#situation:"discovered:", mutagate.mjs#hasFoundMark, mutagate.mjs#publish:"latest.found", mutagate.mjs#publish:"atomic(resultFile" | `Decide` schedules a pending, unlocked, marked Target. `WorkerStarts`, `WorkerQuits`, `RunStartsOver` and `Publishable` check the mark. |
| `recordWrite` (the generation bump, `bump`: mutagate.mjs#recordWrite:"bump(t)", mutagate.mjs#recordWrite:"paths.includes(t.file)"); `handleHook` PostToolUse mutagate.mjs#handleHook: own-file write mutagate.mjs#handleHook:"ownWrite(c, f)", `--mutate` settle mutagate.mjs#handleHook:"const settle" and loop mutagate.mjs#handleHook:"const v = situation(c, key)" | `EditTarget`, `WriteTest`, `queued`, `HandlerStarts`, `HandlerSkips`, `HandlerGivesUp`, `HandlerPublishes` |
| `runTarget` mutagate.mjs#runTarget: lock mutagate.mjs#runTarget:"lock(targetLock", cached mutagate.mjs#runTarget:"!retryable(cached)", attempts mutagate.mjs#runTarget:"attempt < 2" (stat keys, then fingerprint mutagate.mjs#runTarget:"seen = stamp"), settle mutagate.mjs#runTarget:"c.settle", runner mutagate.mjs#execute:"classify", clipped kill mutagate.mjs#execute:"killed && clipped" and mutagate.mjs#invalidate, attempts count mutagate.mjs#runTarget:"cached.attempts", publish mutagate.mjs#runTarget:"if (published) return identify" with `publish` (fingerprint, then stat keys; generation, fingerprint and stat keys: mutagate.mjs#publish:"now === fp && unwritten"; the write mutagate.mjs#publish:"resultGeneration =") | `StartRun`, `RunnerMeasures`, `Fresh`, `RunStartsOver`, `NewResult`, `Published`, `GateRunClipped` (`run.stamp`) |
| `retryable` mutagate.mjs#retryable, `loadResult` mutagate.mjs#loadResult:"t.fingerprint !==", `verdict` mutagate.mjs#verdict:"pendingBlocked", `situation` mutagate.mjs#situation:"open:" (an unscored Result with no mutant of a file that chose another Target passes, `elsewhere` mutagate.mjs#elsewhere, with a text that names the choice, mutagate.mjs#verdict:"its tests check": unscored, not modeled) | `Retryable`, `Usable`, `Kind`, `Obligation` |
| `claimBlock` mutagate.mjs#claimBlock: one-time flag or round guard mutagate.mjs#claimBlock:"once ? t[once] : t.blocks >= c.config.maxRounds", flag or round count mutagate.mjs#claimBlock:"t.blocks++" | `Claims`, `Decide`'s `blocks` |
| `gate` mutagate.mjs#gate (it reads each Target through `situation`): wait loop mutagate.mjs#gate:"v.running && Date.now() < until", retry loop mutagate.mjs#gate:"retry < 2" with its run mutagate.mjs#gate:"await runTarget(scoped" and out of time mutagate.mjs#gate:"needed = advice(scoped.budgetSec)", decision mutagate.mjs#gate:"claimBlock(c, key, v.once" | `AskStop`, `GateWaits`, `GateWaitEnds`, `GateSeesResult`, `GateStartsRun`, `GateOutOfTime`, `GateStopsTrying`, `GateFindsBusy`, `GateRunPublishes`, `GateRunGivesUp`, `Decide` |
| Target iteration mutagate.mjs#gate:"Object.entries(state(c).targets)", mutagate.mjs#gate:"let worked = false", mutagate.mjs#gate:"if (!worked", mutagate.mjs#gate:"if (!prior?.pass)", mutagate.mjs#sameRun, mutagate.mjs#gate:"prior.report === resultText(v.result)" | `GateWaits` and `GateStartsRun` set `gate.worked`. `Decide` carries it to the next Target with the first decision in `acc`. Before a silent answer on Target 2, `revisit` checks Target 1 again only if the gate waited or ran a Target. |
| copilot.cjs#agentStop:"p.stop_hook_active", copilot.cjs#watchdog:"deadline: true", mutagate.mjs#claimBlock:"s.stopStreak = streak + 1" | `StartStop`, `Watchdog`, `GateEffects`. Mutants 9–11 remove the limit, streak update or progress warning. |
| mutagate.mjs#gate:"if (schedulePending", mutagate.mjs#main:"cmd === 'worker'", copilot.cjs#gateOptions | `WorkerWakes`. Mutant 12 makes the scheduled worker unreachable. |
| copilot.cjs#queue:"s.outbox.push", copilot.cjs#drain:"k.epoch !== outboxGeneration", mutagate.mjs#publish:"deliver(s, key, null)" | `HandlerQueues`, `DrainChecks`, `DrainSends`. Two handlers can queue in either order. The handler checks mutagate.mjs#currentRun under the lock in copilot.cjs#survivor. A CLI retry or generation bump can intervene during drain. A Result that cannot be read keeps the drain entry and lets the handler queue its report: not modeled. |
| Claude `stop` and `write`, harness.cjs#stop, harness.cjs#write | `Decide`'s `stop`: block, warning, or nothing |
| Adapted `wake`, harness.cjs#adapted:"await claimBlock", mutagate.mjs#handleHook:"await pf.wake" | `HandlerPublishes` keeps the block obligation in `target.wake`; `WakeClaims` consumes the shared `Claims` guard and round or error flag. |
| `DEFAULTS.maxRounds` mutagate.mjs#DEFAULTS:"maxRounds" | `MaxRounds = 2` |

`check.mjs` prints each hunk of `scripts/mutagate.mjs`, `scripts/harness.cjs`, `scripts/inputs.cjs`, `scripts/base.cjs` and `scripts/copilot.cjs` that changed since the sync commit. A hunk inside a row above needs a model review; a hunk elsewhere does not. The comments in `Target.tla` and this file cite code by anchor: `<file>#<symbol>` or `<file>#<symbol>:"<marker>"` (the file is in `scripts/`). A symbol resolves to its first definition, and its span runs to the next definition at the same or a smaller indent; a marker is a short exact text of that span. `check.mjs` resolves every anchor (`--anchors` alone, with no TLC) and exits 1 on one that does not resolve, on a citation with a bare line number (`<file>:<line>`) and on fewer anchors than its `FLOOR`. A moved line needs no change. A renamed or removed symbol or a changed marker needs a new anchor and a model review of its row.

## Scope

All configurations use gate mode, two rounds and at most one test per Target. Each input edit changes one Target. A write to an unrelated file can clear every mark without consuming an input edit.

- `revert`, `noRevert` and `lateBase` cover shell tests, discovery and marked workers on one Target. The first two start with a Session base. `lateBase` starts with a missing base that Stop records, or one that remains unavailable.
- `two` covers two Targets, independent locks, either handler order and edits to an earlier Target during a later wait or run. `combined` adds shell tests, a base at SessionStart and marked workers at the same bounds. IDs follow registration order. A shell test for the second Target can appear once the first test exists. Stop takes one scan at entry. During the gate, only registered Targets can receive input edits.
- `copilot` covers one registered Target, the ordinary worker, one CLI retry, the native outbox and a streak cap of two. Real-code replays check the production cap of eight and execute native Stop’s ordinary worker on a discovered Target after its mark clears.
- `adapted` covers one Target with a separate async claim between publication and Stop. It checks P1–P4 and reaches a wake before any Stop. The ghost block counts include wake claims, also when a later gate block replaces their delivery.
- The six default projections omit marked workers with two Targets. The opt-in check covers that combination with a start-time base. No configuration combines two Targets with a late base or native delivery, or native delivery with discovery or a marked worker. The real-code replays bridge particular schedules across those projections.

A wait may end at any time. The gate can clip a run. Native Copilot can hit its watchdog and allow with a progress line. The model treats distinct run IDs as distinct report texts. It merges duplicate worker requests and outer iterations. Each run can still take two attempts. The larger `TWO_BOUNDS` example adds a third Stop.

Assumptions; the result says nothing when one is false:

- A hooked write and its mark-clearing hook are one step. The ordinary profiles clear on the first write call. Native Copilot clears in its spawned handler, and an ordinary test Registration clears its own mark. The marked worker’s pending and mark checks after quiet and its lock acquisition are one step. A real worker can wait for the lock between them. In `RunStartsOver`, the retry mark check (`c.settle` in `runTarget`), the stamp and the Fingerprint of the second attempt form one model step. If a hooked write clears the mark after the check and before the stamp, the Worker starts its second attempt without the mark. The publication guard prevents that attempt from publishing a Result.
- Discovery and the gate’s first read form one step. The scan assumes an eligible, unambiguous test in the Git Repo file list. Git selects R from the base commit, HEAD or the empty tree. If a rebase, reset or branch switch leaves HEAD without the base commit in its history, R is HEAD and the scan misses a test that the commits of HEAD hold (a reset that takes the test out of the commits leaves it changed, and the scan finds it). The scan also compares with the old base commit if available. A dirty file counts only when its saved SHA-1 changes. The model abstracts that comparison as equality of bytes. It omits nested repos, ignored files, out-of-repo symlinks, ambiguity and oldest-warning order, the 20-attempt cap and overflow hints, and unreadable or unsaved dirty files beyond the size or 1,000-path limits.
- Root Stop performs discovery. SubagentStop and TaskCompleted skip the scan. The model excludes the CLI check envelope and the unknown profile, whose unrelated synchronous write can leave a mark intact.
- The fingerprint covers every byte the runner reads (`inputFiles`). A runner that reads a file outside it is not modeled.
- Every write to a fingerprinted file changes its stat key (size, mtime, ctime, inode). Ceiling: a filesystem whose timestamps are too coarse to see an edit and its undo, and a tool that restores the timestamps; there an edit and its undo during a run can again publish the result of the other bytes (F1).
- No runner writes a fingerprinted file during a normal run; one that does would never publish (the target stays pending).
- A file with inline tests that is its own test (Rust): the write that registers it is `WriteTest`; each later write to it is one `EditTarget` and registers nothing (mutagate.mjs#handleHook:"ownWrite(c, f)").
- Per-Target flags represent the newest handler scan. Older handlers yield in `settle`. Two published handler runs can still have outstanding queue writes.
- These code spans are one step each: the gate's final verdict and its answer (mutagate.mjs#gate:"if (v?.result) v = situation(c, key)" to mutagate.mjs#gate:"claimBlock(c, key, v.once"; an edit in between counts as after the answer); the second fingerprint, the stat keys and the state write (mutagate.mjs#publish); the lock, the stat keys and the first fingerprint (mutagate.mjs#runTarget:"lock(targetLock" to mutagate.mjs#runTarget:"seen = stamp"). The runner reads all files at one instant (`RunnerMeasures`); a split read changes nothing, because any write between the two stat keys stops the publish.
- `GateWaits` records the first poll of a running Target. If no time remains for a poll, `GateWaitEnds` can judge a busy Target immediately. When the gate waits in `lock()` for a background run and then takes its cached Result (mutagate.mjs#runTarget:"!retryable(cached)"), the model uses `GateWaits`, `HandlerPublishes` and `GateSeesResult`.
- After the gate's second run, the code decides on the verdict of the returned result; the model re-reads it. Only the one-time flag of a non-pass block can differ; a silent stop cannot.
- The `--mutate` handler reads the situation of a target and then waits in `lock()` (mutagate.mjs#handleHook:"if (v?.kind !== 'pending') continue" to mutagate.mjs#runTarget:"lock(targetLock"); `HandlerStarts` is one step. So in the code the handler can take the lock after a gate run published an error result that can be tried again, and run the second attempt; the model has no handler run on a retry. The gate then finds the target running and gives a block or a warning, and `Fresh` guards the publish of the handler, so no promise depends on it.
- A handler run that starts less than `runBudgetSec` before the end of the handler (850 s) can be a Clipped run (mutagate.mjs#execute:"killed && clipped"); the model has `GateRunClipped` only. The code then clears `resultGeneration`, so the target is Stale and stays pending.
- If the first pass neither waits for a run nor runs a Target, the code visits each Target once. For input edits in the two-Target model, those reads and the answer form one step. Input edits during a gate call can occur after the gate has waited for a run or started a run, also between two tries and while it reads the next Target. The model combines publication and the current Target decision. Before a silent answer on Target 2, it rechecks Target 1 if the gate waited or ran. The code rechecks each passing Target before any nonblocking answer after that work, including an answer with a warning. A changed pass replaces its previous output. A further wait or run repeats the check within the original deadline. The model excludes edits during the recheck and output.
- For a Target the gate judged as pass, P1 detects only a change in bytes. It compares the bytes the run measured with the bytes at the answer. The replays in `test/stop-races.mjs` cover a new below-threshold Result on the same bytes and an edit during a repeated check.

Not modeled: `unscored` results (a final "no mutants to test" lets the agent stop with no message by design, README exit codes), deleted tests, waivers, secondary targets (the gate skips them by design), a target whose file is gone (the gate removes it), a target whose language has no Language profile (a target of a newer mutagate in the same session state: the gate skips it with no message and keeps it for the gate of that mutagate), `advise` mode, the Codex envelope and multiple sessions. The adapted projection models claim accounting only: duplicate report text, parent ownership, held wake delivery and overlapping Stop hooks are covered by `test/core.test.mjs` and `test/adapters/adapters.test.mjs`. It keeps one outstanding async obligation per Target and permits its claim before or after a gate claim; it does not model process death after delivery but before the wake claim. The model excludes three or more Targets, two Targets under Copilot, new Registrations after the entry scan, subagent agentStop, the write probe, CLI report printing, duplicate spawns and process death after a claim. Two runs of one generation with equal `started_at` are indistinguishable. TLC assumes distinct run timestamps and an atomic fingerprint snapshot. Stop and drain are serialized. An allowed or warned Stop ends the session. The watchdog cannot interrupt scheduling before the claim. It can interrupt synchronous phases in the model. The real timer runs when JavaScript yields. Wait completion, run cost, runner outcome and chain reset are nondeterministic. A real handler scans in insertion order. Independent file writes after drain hashes the inputs are outside P5. The model admits a generation bump while drain waits.

## Tell a real bug from a modeling error

1. Read the counterexample with `/statechart`, or open `tlc.out` from the path that `check.mjs` prints.
2. For each step, open the code that the action's anchor names at the current commit. When the code cannot take the step (a guard, a lock or an order that the model lacks), the model is wrong: fix the action, cite the anchor, rerun with `--mutants`.
3. When the code can take every step, replay the path in `repro.mjs` with the fixture, `write` (PostToolUse) and a runner seam that changes files between reads, like the F1 tests. When the replay shows the bad stop, it is a real bug: report it with the steps in the code's words, add a `finding` test and an expected counterexample row with a new finding ID, and add it to Known gaps and limits. Never weaken a property or the model to make it pass, and change product code only when the user asks.

## When a change is intended

1. Read the hunks that `check.mjs` prints and find their rows in Coverage.
2. Change the model actions in those rows to match the new code. Update the anchors in `Target.tla` and in this file (`check.mjs --anchors` names each one that no longer resolves).
3. Run `check.mjs --mutants`. When a mutant no longer applies, rewrite its model text in `MUTANTS` so it breaks the same guard.
4. When a finding is fixed, the table shows an unexpected hold and its `finding` test in `repro.mjs` fails. Expect the property to hold, turn the test into a `holds` test with the fixed outcome, and move the finding from Known findings to a one-line "Fixed in <commit>" note.
5. When the code adds a state that a property depends on (a new result status, a new block reason, a new actor), add it to the model before you trust a pass.
6. Move the sync commit (this file and `SYNC` in `check.mjs`) to the new commit.
