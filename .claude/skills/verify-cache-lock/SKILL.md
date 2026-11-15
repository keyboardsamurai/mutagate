---
name: verify-cache-lock
description: Model-check the mutagate cache lock (lock, abandoned, owner, dead, the release function, the .break path and updateState in scripts/mutagate.mjs; ADR-0023) with TLA+/TLC, and replay its paths on the real code one syscall at a time. Use before you commit a change to any of these functions or to a lock budget, when you review such a change, or when you ask whether parallel hook calls, workers and killed processes can end in two holders of one lock or a lost update of the session state.
---

# Verify the cache lock

Every hook call, worker and CLI call of one session shares one data dir. `lock` (one file, `wx`, pid and token, heartbeat, `.break`) keeps them apart. Three promises, checked over every order of the syscalls of three processes in a TLA+ model:

- **P1 `OneHolder`.** Two processes never hold the same lock at once. Harm: two mutation runs of one target at once, or two writers of one session state.
- **P2 `NoLostUpdate`.** An update that `updateState` wrote stays in the session state. Harm: a test registration is gone, the gate never sees the target, the agent stops on a weak test, and mutagate says nothing.
- **P3 `HealthyHoldersExclude`.** Two processes that were never frozen never hold the same lock at once. ADR-0023 says that only a holder that does not touch its lock loses it. Harm: as P1, for processes that did nothing wrong.

Two more checks ride along. `DepthIsEnough`: no process needs a break level above `.break.break`, so the model cuts nothing off. `GoalNoTakeover` is a goal, not a property: it must break, which shows that the model can break the lock of a killed process, so P1 does not pass only because nothing ever breaks a lock.

Tool: TLA+ with the TLC model checker, because the question is the order of steps among processes, not one function's input. `repro.mjs` replays model paths on the real `scripts/mutagate.mjs`: each process is a child that stops before each syscall of `lock` and of the state file, and the test lets one child take one step at a time. It fails when the code is at another step than the path names.

## Run

From the repo root:

```sh
node .claude/skills/verify-cache-lock/check.mjs             # about 7 s
node .claude/skills/verify-cache-lock/check.mjs --mutants   # about 10 s; after you change Lock.tla: each variant must give its outcome
PROCS=4 node .claude/skills/verify-cache-lock/check.mjs     # the kill rows with four processes, about 70 s
```

Needs Java 11+ and `tla2tools.jar` at `~/.cache/tla/tla2tools.jar` or in `TLA2TOOLS`. Pinned: TLC2 Version 2026.10.24.013619 (rev 2ef2af8), sha256 `d15655eeaff4b3f7b3d65c46b838bc0f35d131b2ef4b1e473689b62c98d4726f`; `check.mjs` warns on another jar. Exit 0: every outcome as expected. Exit 1: read the table. Exit 2: no TLC.

The configurations say what goes wrong besides the order of steps. `kill`: a signal ends up to two processes at any step (a hook timeout). `sleep`: the system sleeps once for over 60 s. `sleepKill`: one kill and one sleep. `freeze`: one process stops once for over 60 s while the others run (SIGSTOP, a paused VM).

Baseline at the sync commit `0450d88` (exit 0):

```
kill      OneHolder             holds   ok
kill      NoLostUpdate          holds   ok
kill      DepthIsEnough         holds   ok
kill      GoalNoTakeover        broken  ok, goal reached
sleep     OneHolder             holds   ok
sleep     NoLostUpdate          holds   ok
sleepKill OneHolder             broken  ok, known finding F1
sleepKill NoLostUpdate          broken  ok, known finding F1
sleepKill DepthIsEnough         holds   ok
freeze    OneHolder             broken  ok, the ceiling that ADR-0023 states
freeze    HealthyHoldersExclude broken  ok, known finding F2
freeze    DepthIsEnough         holds   ok
real-code replays: 2 "holds" tests and 3 "finding" tests pass
```

Read every TLC result with the pstack `/statechart` skill: it tells each violation as its shortest path in plain words and shows which violations a change fixes; on a pass it draws how the lock moves between states. Its inputs are here: `Lock.tla`, `Lock.cfg` (the `kill` configuration; expected broken there: `GoalNoTakeover` only) and `Lock.map.mjs` (the labels in this repo's words). For a row that `check.mjs` flags, give it the `Lock.tla` and `Lock.cfg` in the folder that `check.mjs` prints, with this folder's `Lock.map.mjs`.

## Known findings (not fixed at the sync commit)

Each one needs a stop of over 60 s that starts inside a window of a few syscalls, while two processes wait for one lock. No measurement says how often that is; it is rare. The paths are real: `repro.mjs` shows each on the code, with both processes back from `updateState` and one update gone.

- **F1 (P1, P2; `sleepKill`).** After a system sleep, a breaker removes the lock of a process that runs. Two roots:
  - *Empty lock file, mutagate.mjs:141.* A lock file is empty between `openSync` (128) and `writeFileSync` (129), and `owner` reads an empty or missing file as `{}`. Then `n.token === o.token` is `undefined === undefined`: true for two different files. Only `abandoned(p, n)` is left, and after a sleep the new file is also over 60 s old by the wall clock; the wait of line 140 does not apply to the file that the breaker reads again. Path: A is killed between 128 and 129. B and C wait until the empty file is abandoned, and both decide to break it. B breaks it under `.break` and creates its own lock file (128). C takes `.break` and reads `{}` again. The system sleeps. C finds the file of B old and removes it, then takes the lock. B writes its pid into its removed file (129) and has the lock too.
  - *Break lock with no wait, mutagate.mjs:140.* `lock(p + '.break', 0)` has budget 0, so `Math.min(15000, budget / 2)` is 0: a waiter breaks a `.break` that is over 60 s old at once, also when its holder runs. Path: A is killed with the lock. B takes `.break`, finds the lock still abandoned, and is about to remove it. The system sleeps. C finds `.break` old, removes it under `.break.break`, takes `.break`, and is also about to remove the lock. B removes the lock of A and creates its own. C removes the lock of B and creates its own. `check.mjs --mutants` variant 7 closes the first root in the model and still breaks P1 on this path.
- **F2 (P3; `freeze`).** A frozen holder makes two other processes hold the lock. Root: the breaker's check and its `rmSync` (mutagate.mjs:141) are two syscalls, and so are the read and the `unlinkSync` of release (132). Path: A holds the lock and is frozen for over 60 s. B sees no touch, takes `.break`, finds the lock of A still abandoned, and is about to remove it. A continues and releases: it removes its own lock file. C creates a new lock file. B removes it, and takes the lock. B and C were never frozen. ADR-0023 says "its release then deletes nothing"; here the breaker deletes the file of a third process.

`freeze OneHolder` is broken by design: the frozen holder loses its lock and does not know (ADR-0023, Consequences). It is listed as the ceiling, not as a finding.

## Coverage at sync commit `0450d88`

Move this commit forward (here and `SYNC` in `check.mjs`) only after you confirmed that the model describes the code at the new commit.

| Code at `0450d88`, scripts/mutagate.mjs | Model |
| --- | --- |
| `json` 25, `cacheJson` 27, `state` 115-117 | `ReadState`: one read of the state file |
| `atomic` 33-38 | `WriteState`: the rename (37) is the step |
| `alive` 118, `owner` and `dead` 120 | `alive`, `Owner` (`{}` for no file and for an empty file), `Dead` |
| `abandoned` 121 | `abandoned` in `Stat` and `Recheck`; `old`, `Age`, `Sleep` |
| `lock` 122-148: token 124 | `tok`, `FreshTok` |
| `openSync(p, 'wx')` 128, `writeFileSync` 129 | `Open`, `Write` |
| heartbeat 131 | `Touch` (level 0 only) |
| release function 132 | `Release` and `Drop` (the lock), `Unbreak` and `Unlink` (`.break`) |
| `owner`, `statSync` 138; `seen` 139; decision and `lock(p + '.break', 0)` 140 | `ReadOwner`, `Stat` (`window`), the levels 1 and 2 |
| re-check, `rmSync`, `unbreak`, `continue` 141 | `Reread`, `Recheck`, `Remove`, `Unbreak`, `Unlink` |
| budget end and poll 142-145 | `NoLock`: poll again or give up, a free choice |
| `updateState` 149-160 | `ReadState`, `WriteState`, `Release`, `Drop`; "busy" for `session state busy` (151) |

`check.mjs` prints each hunk of `scripts/mutagate.mjs` that changed in lines 25-38 and 113-160 since the sync commit; such a hunk needs a model review. The comments in `Lock.tla` cite these lines. `repro.mjs` names the syscall of each step (`open`, `write`, `owner`, `stat`, `rm`, `unlink` with the level; `read` and `put` for the state file).

## Scope

Verified: every order of the syscalls of 3 processes that each call `updateState` once on one session state file, with the faults of each configuration. A waiter may give up at any poll, and a file may get old as soon as its process is dead or frozen, so time is free choice. About 24,000 distinct states under `kill`, 82,000 under `sleepKill`, 75,000 under `freeze`. One run with `PROCS=4`: `kill` holds over 4,712,495 states.

Assumptions; the result says nothing when one is false:

- Each `fs` call in `lock` is one step. `owner` (`existsSync`, then `readFileSync`) counts as one read: a split gives `{}` or the content of a later instant, and the model reaches both.
- A pid names one process for every process: no pid is used again while a lock file names it, and all processes share one pid namespace. A sandbox with its own pid namespace that shares the cache root sees each outside holder as dead and breaks its lock at once.
- A lock file gets over 60 s old only when its process is dead or frozen, or after a system sleep. So a process that runs is never away for 60 s between two steps, and the wall clock and the file mtimes agree (no clock step, no network filesystem with another clock).
- The wait of lines 139-140 is not modeled as time; the model assumes its effect: at level 0 a process that runs touches or releases its lock before the wait of a waiter ends. That is 15 s against the 10 s heartbeat for a target lock, and 2.5 s against an `updateState` of about 1 ms for the state lock. It needs a holder whose event loop is free at least every 5 s, and a monotonic clock that does not count system sleep (Linux and macOS; not checked on Windows). `check.mjs --mutants` variant 4 shows that the `sleep` rows break without this wait.
- POSIX files: a write through the fd of a removed file changes nothing at the path.

Not shown able to fail: the two token checks (132, and `n.token === o.token` in 141). With kills only a process that runs never loses its lock, so they guard nothing there (variants 5 and 6 hold); they matter after a sleep or a freeze, where F1 and F2 break the checks already.

Not modeled: that a waiter gets the lock in the end (an empty `.break` of a killed breaker stops every break for 60 s); torn state JSON (`cacheJson`); the prune (prune.cjs:18, 29) and `inFlight` (212), which read `abandoned`; what the other holders do inside the lock (`runTarget` 417; tool install, JVM compile and .NET locks, runners.cjs:11), they share `lock`, so P1 is their exclusion too; more than two kills, two sleeps, a kill with a freeze; Windows.

## Tell a real bug from a modeling error

1. Read the counterexample with `/statechart`, or open `tlc.out` in the folder that `check.mjs` prints.
2. For each step, open the code line that the action's comment cites at the current commit. When the code cannot take the step (a guard or an order that the model lacks), the model is wrong: fix the action, cite the line, rerun with `--mutants`.
3. When the code can take every step, replay the path in `repro.mjs`: one `step(process, ...)` call per model action, `kill` for a signal, `age` for 60 s with no touch (and for a sleep), `+20s` on a `stat` for the wait of line 140. When the replay ends with both processes done and an update gone, it is a real bug: report it with the steps in the code's words, keep the replay as a `finding` test, add a `CHECKS` entry with a new id (`F3`), and add it to Known findings. Never weaken a property or the model to make it pass, and change product code only when the user asks.
4. A "holds" replay that fails with "is at another step than the model path" means that the code's syscalls changed order or number. Read the hunk, then decide between 2 and 3.

## When a change is intended

1. Read the hunks that `check.mjs` prints and find their rows in Coverage.
2. Change the model actions in those rows to match the new code, one action per syscall. Update the line citations in `Lock.tla`, in `repro.mjs` and in this file, and the step lists of the replays.
3. Run `check.mjs --mutants`. When a variant no longer applies, rewrite its model text in `MUTANTS` so it changes the same guard.
4. When a finding is fixed, its rows show `NOT BROKEN` and its `finding` test in `repro.mjs` fails. Set its `CHECKS` entries to `holds`, turn the test into a `holds` test with the fixed outcome, add a variant that puts the old code back and must break the check, and move the finding to a one-line "Fixed in <commit>" note. Then look at variants 5 and 6: a fix can make a token check necessary, and its rows must then say `broken`.
5. When the code adds a state that a property depends on (a new way to judge a lock abandoned, a new file beside the lock, a new budget), add it to the model before you trust a pass.
6. Move the sync commit (this file and `SYNC` in `check.mjs`) to the new commit.
