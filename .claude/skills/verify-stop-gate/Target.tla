------------------------------- MODULE Target -------------------------------
\* Registered Targets of one Claude Code or Copilot session in mutagate, mode gate, default maxRounds.
\* Code: scripts/mutagate.mjs and scripts/harness.cjs. The comments cite the code by anchors (SKILL.md).
\* Each action is one step that the code does without a gap that matters here; SKILL.md lists the merged gaps.
EXTENDS Integers, FiniteSets

CONSTANTS NumTargets, Copilot, StreakCap, MaxCli, MaxEdits, MaxStops, MaxRounds, Discovery, LateBase,
          Revert  \* TRUE: an edit can restore bytes that an earlier fingerprint saw. FALSE: each edit makes new bytes.

ASSUME NumTargets \in {1, 2} /\ (Copilot => NumTargets = 1)

VARIABLES
  content,  \* the bytes of the target's input files now, as one value; fingerprint() hashes them (mutagate.mjs#fingerprint, mutagate.mjs#stamp)
  target,   \* s.targets[key] of the session state (mutagate.mjs#newTarget); blocks counts below blocks (mutagate.mjs#claimBlock:"t.blocks++");
            \* belowBlocks and allBlocks are ghost counts of the below blocks and of every block
  result,   \* the result file (mutagate.mjs#publish:"atomic(resultFile"); ranOn is a ghost: the bytes that the runner measured
  lock,     \* the holder of the target lock (mutagate.mjs#runTarget:"lock(targetLock")
  run,      \* the runTarget call that holds the lock (mutagate.mjs#runTarget)
  queued,   \* a newer async PostToolUse --mutate handler waits for quiet (mutagate.mjs#handleHook:"const settle")
  gate,     \* the gate call of the Stop hook (mutagate.mjs#gate)
  stop,     \* what the last Stop hook told the agent (harness.cjs#stop)
  judged,   \* ghost: what the gate judged when it answered
  edits,    \* every write to the input files so far; runTarget's stat keys (inputs.cjs stamp) change with each one
  test,     \* unregistered test bytes per Target; None after Registration
  base,     \* Session base at start/stop, absent (none) or unavailable (never) (base.cjs#record)
  worker,   \* outstanding marked workers; cp.worker is the ordinary native worker (mutagate.mjs#schedule)
  stops, cur, acc, cp

vars == <<content, target, result, lock, run, queued, gate, stop, judged, edits, stops, cur, acc, cp, test, base, worker>>

Targets == 1..NumTargets
At(f, i, v) == [f EXCEPT ![i] = v]
None == -1  \* no bytes, no fingerprint
NextContent(c) == IF Revert THEN 1 - c ELSE c + 1
NoRun == [by |-> "none", phase |-> "idle", generation |-> 0, fp |-> None, stamp |-> 0, ranOn |-> None,
          attempt |-> 0, cachedAttempts |-> 0, cachedFp |-> None, marked |-> TRUE]
NoResult == [id |-> 0, status |-> "none", total |-> 0, attempts |-> 0, agentCaused |-> FALSE, ranOn |-> None, late |-> FALSE]
IdleGate == [phase |-> "idle", retry |-> 0, had |-> FALSE, worked |-> FALSE]

Init ==
  /\ content = [i \in Targets |-> 0]
  /\ target = [i \in Targets |-> [registered |-> FALSE, found |-> FALSE, generation |-> 0, resultGeneration |-> 0, fingerprint |-> None,
               blocks |-> 0, pendingBlocked |-> FALSE, errorBlocked |-> FALSE, dropped |-> 0, carried |-> FALSE, belowLast |-> FALSE, fewerAfterBelow |-> FALSE, dropBlocks |-> 0, belowBlocks |-> 0, allBlocks |-> 0]]
  /\ result = [i \in Targets |-> NoResult]
  /\ lock = [i \in Targets |-> "free"]
  /\ run = [i \in Targets |-> NoRun]
  /\ queued = [i \in Targets |-> FALSE]
  /\ test = [i \in Targets |-> None]
  /\ base = [at |-> IF LateBase THEN "none" ELSE "start", test |-> test]
     \/ (LateBase /\ base = [at |-> "never", test |-> test])
  /\ worker = [i \in Targets |-> FALSE]
  /\ gate = IdleGate
  /\ stop = "working"
  /\ judged = [i \in Targets |-> [kind |-> "none", ranOn |-> None, content |-> None, limited |-> FALSE, dropDue |-> FALSE]]
  /\ edits = [i \in Targets |-> 0]
  /\ stops = 0
  /\ cur = 1
  /\ acc = "allowed"
  /\ cp = [streak |-> 0, inRow |-> 0, worker |-> FALSE, cli |-> 0, toQueue |-> {},
            outbox |-> 0, reported |-> 0, drain |-> 0, eligible |-> FALSE, fp |-> None, stale |-> FALSE, sent |-> FALSE]

\* loadResult, mutagate.mjs#loadResult. resultGeneration 0 is null.
Usable(i) == /\ target[i].registered
          /\ result[i].status # "none"
          /\ target[i].resultGeneration = target[i].generation
          /\ target[i].fingerprint = content[i]
\* retryable, mutagate.mjs#retryable
Retryable(i) == result[i].status = "error" /\ result[i].attempts < 2
\* verdict, mutagate.mjs#verdict:"pendingBlocked"
\* dropped 0/1/2 is mutantsDropped absent/positive/0: no drop, block due, block consumed (mutagate.mjs#newTarget, mutagate.mjs#claimBlock).
View(t, r) == IF t.dropped = 1 /\ r.status = "pass" /\ r.total = 0 THEN "dropped" ELSE r.status
Kind(i) == IF ~Usable(i) THEN "pending" ELSE IF Retryable(i) THEN "retry" ELSE View(target[i], result[i])
Open(i) == Kind(i) \in {"pending", "retry"}  \* mutagate.mjs#situation:"open:"
\* The agent can act: no Stop hook runs, and the last Stop did not let it stop.
Working == cp.drain = 0 /\ gate.phase = "idle" /\ stop \in {"working", "blocked"}

----------------------------------------------------------------------------
\* The agent

\* PostToolUse on the test file. register keeps the generation when the tests are the same (mutagate.mjs#register:"same =").
CanEdit == edits[1] + (IF NumTargets = 2 THEN edits[2] ELSE 0) < MaxEdits

DuringWork == NumTargets = 2 /\ gate.phase # "idle" /\ gate.worked /\ acc # "recheck"
Wrote(i) == target[i].registered \/ test[i] # None
ChangedInSession(i) == test[i] # None /\ base.at \in {"start", "stop"} /\ test[i] # base.test[i]
ClearMarks == [u \in Targets |-> [target[u] EXCEPT !.found = FALSE]]
CanWrite(i) == Working \/ (DuringWork /\ target[i].registered)

WriteTest(i) ==
  /\ CanWrite(i)
  /\ i = 1 \/ target[1].registered  \* IDs follow insertion order.
  /\ CanEdit
  /\ content' = At(content, i, NextContent(content[i]))
  /\ target' = IF target[i].registered THEN ClearMarks
               ELSE [ClearMarks EXCEPT ![i].registered = TRUE, ![i].generation = 1]
  /\ test' = At(test, i, None)
  /\ queued' = [u \in Targets |-> u = i \/ target[u].registered]
  /\ stop' = IF gate.phase = "idle" THEN "working" ELSE stop
  /\ edits' = At(edits, i, edits[i] + 1)
  /\ UNCHANGED <<result, lock, run, gate, judged, stops>>
  /\ UNCHANGED <<cur, acc, cp, base, worker>>

\* PostToolUse on the target file (mutagate.mjs#recordWrite:"bump(t)").
EditTarget(i) ==
  /\ CanWrite(i) \/ (Copilot /\ cp.drain # 0)
  /\ target[i].registered  \* mutagate.mjs#recordWrite:"paths.includes(t.file)"
  /\ CanEdit
  /\ content' = At(content, i, NextContent(content[i]))
  /\ target' = [ClearMarks EXCEPT ![i].generation = @ + 1]
  /\ queued' = [u \in Targets |-> u = i \/ target[u].registered]
  /\ stop' = IF gate.phase = "idle" THEN "working" ELSE stop
  /\ edits' = At(edits, i, edits[i] + 1)
  /\ UNCHANGED <<result, lock, run, gate, judged, stops>>
  /\ UNCHANGED <<cur, acc, cp, test, base, worker>>

\* A write outside all Fingerprint inputs clears every mark without changing a stamp (mutagate.mjs#recordWrite:"delete t.found").
OtherWrite ==
  /\ Discovery /\ (Working \/ DuringWork) /\ target[1].registered
  /\ target' = ClearMarks
  /\ queued' = [u \in Targets |-> target[u].registered]
  /\ stop' = IF gate.phase = "idle" THEN "working" ELSE stop
  /\ UNCHANGED <<content, edits, result, lock, run, gate, judged, stops, cur, acc, cp, test, base, worker>>

\* An unregistered shell test can appear before the scan. A registered shell edit is OutsideEdit.
ShellWriteTest(i) ==
  /\ Discovery /\ Working /\ ~target[i].registered /\ CanEdit
  /\ i = 1 \/ Wrote(1)
  /\ test' = At(test, i, IF test[i] = None THEN 0 ELSE NextContent(test[i]))
  /\ content' = At(content, i, NextContent(content[i]))
  /\ edits' = At(edits, i, edits[i] + 1)
  /\ UNCHANGED <<target, result, lock, run, queued, gate, stop, judged, stops, cur, acc, cp, base, worker>>

\* The files change with no hook call in this session: a shell command, another agent or a person.
OutsideEdit(i) ==
  /\ stop \in {"working", "blocked"}
  /\ NumTargets = 1 \/ gate.phase = "idle" \/ DuringWork
  /\ target[i].registered
  /\ CanEdit
  /\ content' = At(content, i, NextContent(content[i]))
  /\ edits' = At(edits, i, edits[i] + 1)
  /\ UNCHANGED <<target, result, lock, run, queued, gate, stop, judged, stops>>
  /\ UNCHANGED <<cur, acc, cp, test, base, worker>>

\* A root Stop records a missing base or registers the changed tests before the gate reads its Targets
\* (mutagate.mjs#rootGate, mutagate.mjs#discover:"r.created", mutagate.mjs#register:"found: found").
AskStop ==
  /\ Working /\ stops < MaxStops
  /\ Discovery \/ target[1].registered
  /\ LET rec == base.at = "none"
         found(i) == Discovery /\ ChangedInSession(i) /\ ~target[i].registered
     IN /\ base' = IF rec THEN [at |-> "stop", test |-> test] ELSE base
        /\ target' = [i \in Targets |-> IF found(i) THEN [target[i] EXCEPT !.registered = TRUE, !.generation = 1, !.found = TRUE] ELSE target[i]]
        /\ test' = [i \in Targets |-> IF found(i) THEN None ELSE test[i]]
        /\ IF target'[1].registered
           THEN /\ gate' = [IdleGate EXCEPT !.phase = "wait"]
                /\ UNCHANGED stop
           ELSE /\ stop' = "allowed"
                /\ UNCHANGED gate
  /\ stops' = stops + 1
  /\ UNCHANGED <<content, result, lock, run, queued, edits, judged, worker>>

----------------------------------------------------------------------------
\* runTarget

\* The lock is taken, then the stat keys and the fingerprint (mutagate.mjs#runTarget:"lock(targetLock", mutagate.mjs#runTarget:"seen = stamp").
StartRun(i, by) ==
  /\ lock' = At(lock, i, by)
  /\ run' = At(run, i, [by |-> by, phase |-> "started", generation |-> target[i].generation, fp |-> content[i], stamp |-> edits[i],
             ranOn |-> None, attempt |-> 1,
             cachedAttempts |-> IF Usable(i) /\ result[i].status = "error" THEN result[i].attempts ELSE 0,
             cachedFp |-> target[i].fingerprint, marked |-> (by # "foundWorker" \/ target[i].found)])

\* The runner reads the files some time after runTarget took the fingerprint (mutagate.mjs#runTarget:"seen = stamp", mutagate.mjs#execute:"classify").
RunnerMeasures(i) ==
  /\ run[i].phase = "started"
  /\ run' = At(run, i, [run[i] EXCEPT !.phase = "measured", !.ranOn = content[i]])
  /\ UNCHANGED <<content, target, result, lock, queued, gate, stop, judged, edits, stops>>
  /\ UNCHANGED <<cur, acc, cp, test, base, worker>>

\* The publish check: the generation, the fingerprint and the stat keys are the same as at the start (mutagate.mjs#publish:"now === fp && unwritten").
\* A write that restores the bytes still changes the stat keys.
Fresh(i) == target[i].generation = run[i].generation /\ content[i] = run[i].fp /\ edits[i] = run[i].stamp

Publishable(i) == Fresh(i) /\ (run[i].by = "foundWorker" => target[i].found)  \* mutagate.mjs#publish:"latest.found"

Outcomes == {"pass", "fewer", "below", "errorAgent", "errorInfra"}
NewResult(i, o) ==
  [id |-> IF Copilot THEN result[i].id + 1 ELSE 0, status |-> IF o = "fewer" THEN "pass" ELSE IF o \in {"pass", "below"} THEN o ELSE "error", total |-> IF o = "fewer" THEN 0 ELSE 1,
   attempts |-> IF o \in {"pass", "fewer", "below"} THEN 0
                ELSE IF run[i].cachedAttempts > 0 /\ run[i].cachedFp = run[i].fp THEN run[i].cachedAttempts + 1 ELSE 1,  \* mutagate.mjs#runTarget:"cached.attempts"
   agentCaused |-> o = "errorAgent",
   ranOn |-> run[i].ranOn, late |-> (run[i].by = "foundWorker" /\ ~target[i].found)]
\* The last below Result supplies the total: the stored Result, or carried (belowMutants) while error Results replace it; a drop stores one fact
\* (mutagate.mjs#publish:"latest.belowMutants", mutagate.mjs#dropResult). Ghosts: belowLast, the last pass or below publication was below;
\* fewerAfterBelow, the current fewer pass came after it.
Published(i, o) == LET below == result[i].status = "below" \/ target[i].carried IN
                   [target[i] EXCEPT !.fingerprint = run[i].fp, !.resultGeneration = run[i].generation,
                    !.dropped = IF @ = 0 /\ below /\ o = "fewer" THEN 1 ELSE @,
                    !.carried = target[i].dropped = 0 /\ below /\ o \in {"errorAgent", "errorInfra"},
                    !.belowLast = IF o \in {"pass", "fewer", "below"} THEN o = "below" ELSE @,
                    !.fewerAfterBelow = o = "fewer" /\ target[i].belowLast]  \* mutagate.mjs#publish:"resultGeneration ="

\* The files changed during attempt 1: the result is not published, and runTarget runs again (mutagate.mjs#runTarget:"attempt < 2").
RunStartsOver(i) ==
  /\ run[i].phase = "measured"
  /\ ~Publishable(i)  \* mutagate.mjs#publish:"now === fp && unwritten"
  /\ run[i].attempt = 1  \* mutagate.mjs#runTarget:"attempt < 2"
  /\ run[i].by = "foundWorker" => target[i].found  \* mutagate.mjs#hasFoundMark
  /\ run[i].by = "handler" => ~queued[i]  \* settle, mutagate.mjs#runTarget:"c.settle", mutagate.mjs#handleHook:"const settle"
  /\ run' = At(run, i, [run[i] EXCEPT !.phase = "started", !.generation = target[i].generation, !.fp = content[i], !.stamp = edits[i],
                        !.ranOn = None, !.attempt = 2, !.marked = (run[i].by # "foundWorker" \/ target[i].found)])
  /\ UNCHANGED <<content, target, result, lock, queued, gate, stop, judged, edits, stops>>
  /\ UNCHANGED <<cur, acc, cp, test, base, worker>>

----------------------------------------------------------------------------
\* The async PostToolUse --mutate handler

HandlerStarts(i) ==
  /\ queued[i]
  /\ Cardinality(cp.toQueue) < 2
  /\ Kind(i) = "pending"  \* mutagate.mjs#handleHook:"const v = situation(c, key)"
  /\ lock[i] = "free"  \* mutagate.mjs#runTarget:"lock(targetLock"
  /\ StartRun(i, "handler")
  /\ queued' = At(queued, i, FALSE)
  /\ UNCHANGED <<content, target, result, gate, stop, judged, edits, stops>>
  /\ UNCHANGED <<cur, acc, cp, test, base, worker>>

HandlerSkips(i) ==
  /\ queued[i]
  /\ Kind(i) # "pending"  \* mutagate.mjs#handleHook:"const v = situation(c, key)"
  /\ queued' = At(queued, i, FALSE)
  /\ UNCHANGED <<content, target, result, lock, run, gate, stop, judged, edits, stops>>
  /\ UNCHANGED <<cur, acc, cp, test, base, worker>>

HandlerPublishes(i, o) ==
  /\ run[i].by \in {"handler", "worker", "cli", "foundWorker"}
  /\ run[i].phase = "measured"
  /\ Publishable(i)  \* mutagate.mjs#publish:"now === fp && unwritten"
  /\ result' = At(result, i, NewResult(i, o))
  /\ target' = At(target, i, Published(i, o))
  /\ lock' = At(lock, i, "free")
  /\ run' = At(run, i, NoRun)
  /\ UNCHANGED <<content, queued, gate, stop, judged, edits, stops, test, base, worker>>

HandlerGivesUp(i) ==
  /\ run[i].by \in {"handler", "worker", "cli", "foundWorker"}
  /\ run[i].phase = "measured"
  /\ ~Publishable(i)  \* mutagate.mjs#publish:"now === fp && unwritten"
  /\ run[i].attempt = 2 \/ (run[i].by = "handler" /\ queued[i]) \/ (run[i].by = "foundWorker" /\ ~target[i].found)  \* mutagate.mjs#runTarget:"attempt < 2", mutagate.mjs#runTarget:"c.settle"
  /\ lock' = At(lock, i, "free")
  /\ run' = At(run, i, NoRun)
  /\ UNCHANGED <<content, target, result, queued, gate, stop, judged, edits, stops>>
  /\ UNCHANGED <<cur, acc, cp, test, base, worker>>

----------------------------------------------------------------------------
\* A scheduled --found worker tests the mark after the quiet delay (mutagate.mjs#main:"args.found").
WorkerStarts(i) ==
  /\ worker[i] /\ Kind(i) = "pending"
  /\ target[i].found
  /\ lock[i] = "free"
  /\ StartRun(i, "foundWorker")
  /\ worker' = At(worker, i, FALSE)
  /\ UNCHANGED <<content, target, result, queued, gate, stop, judged, edits, stops, cur, acc, cp, test, base>>

WorkerQuits(i) ==
  /\ worker[i] /\ (Kind(i) # "pending" \/ ~target[i].found)
  /\ worker' = At(worker, i, FALSE)
  /\ UNCHANGED <<content, target, result, lock, run, queued, gate, stop, judged, edits, stops, cur, acc, cp, test, base>>

----------------------------------------------------------------------------
\* The gate

\* verdict's obligation that can block, and its one-time flag (mutagate.mjs#verdict:"pendingBlocked")
Obligation(k, r) == IF k = "pending" THEN "pending"
                    ELSE IF k \in {"error", "retry"} /\ r.agentCaused THEN "error"
                    ELSE IF k = "dropped" THEN "dropped" ELSE IF k = "below" THEN "below" ELSE "none"
\* claimBlock, mutagate.mjs#claimBlock:"once ? t[once] : t.blocks >= c.config.maxRounds": a one-time block only checks its flag; only a below block checks the rounds.
Claims(t, o) == /\ o # "none"
                /\ o = "below" => t.blocks < MaxRounds
                /\ o = "pending" => ~t.pendingBlocked
                /\ o = "error" => ~t.errorBlocked
                /\ o = "dropped" => t.dropped = 1
\* The gate answers on target record t, result r and verdict kind k (mutagate.mjs#gate:"claimBlock(c, key, v.once").
\* A pass has obligation none: no block and no warning, so the Stop hook writes nothing (harness.cjs#stop).
Decide(i, t, r, k) ==
  LET o == Obligation(k, r)
      limited == Copilot /\ cp.streak >= StreakCap
      claim == Claims(t, o) /\ ~limited
      answer == IF claim \/ acc = "blocked" THEN "blocked"
                ELSE IF k # "pass" \/ acc = "warned" THEN "warned" ELSE "allowed"
      more == i < NumTargets /\ target[NumTargets].registered /\ acc # "recheck"
      \* After a wait or run, check the earlier pass before a silent answer (mutagate.mjs#gate:"if (!worked", mutagate.mjs#gate:"const v = situation(c, key)").
      revisit == i = 2 /\ answer = "allowed" /\ gate.worked
      claimed == At(target, i, IF claim
               THEN [t EXCEPT !.blocks = @ + (IF o = "below" THEN 1 ELSE 0),  \* mutagate.mjs#claimBlock:"t.blocks++"
                              !.pendingBlocked = @ \/ o = "pending",
                              !.errorBlocked = @ \/ o = "error",
                              !.dropped = IF o = "dropped" THEN 2 ELSE @,
                              !.dropBlocks = @ + (IF o = "dropped" THEN 1 ELSE 0),
                              !.belowBlocks = @ + (IF o = "below" THEN 1 ELSE 0),
                              !.allBlocks = @ + 1]
               ELSE t)
  IN
  /\ worker' = At(worker, i, worker[i] \/ (~Copilot /\ k = "pending" /\ t.found /\ lock[i] \in {"free", "gate"}))
  /\ target' = claimed
  /\ cur' = IF more THEN i + 1 ELSE 1
  /\ acc' = IF more THEN answer ELSE IF revisit THEN "recheck" ELSE "allowed"
  /\ stop' = IF more \/ revisit THEN stop ELSE answer
  /\ judged' = At(judged, i, [kind |-> k, ranOn |-> r.ranOn, content |-> content[i], limited |-> limited, dropDue |-> k # "pending" /\ t.fewerAfterBelow /\ r.status = "pass" /\ r.total = 0])
  /\ gate' = IF more \/ revisit THEN [IdleGate EXCEPT !.phase = "wait", !.worked = more /\ gate.worked] ELSE IdleGate

\* Report delivery after a successful claim precedes the next gate call (mutagate.mjs#reached:"if (text || pass)").
\* Schedule only when pending without a runner (mutagate.mjs#gate:"if (schedulePending").
GateEffects ==
  IF ~Copilot THEN UNCHANGED cp ELSE
  LET answered == gate'.phase = "idle"
      claim == answered /\ stop' = "blocked"
      pending == answered /\ judged'[1].kind = "pending" /\ lock'[1] = "free"
      pass == View(target'[1], result'[1]) = "pass" /\ ~(answered /\ judged'[1].kind = "dropped") /\ (result'[1].id # result[1].id \/ (answered /\ judged'[1].kind = "pass"))
      report == claim /\ judged'[1].kind # "pending"
  IN cp' = [cp EXCEPT !.streak = IF claim THEN @ + 1 ELSE @,
                      !.inRow = IF claim THEN @ + 1 ELSE @,
                      !.worker = @ \/ pending,
                      !.outbox = IF report /\ @ = result'[1].id THEN 0 ELSE @,
                      !.reported = IF pass THEN 0 ELSE IF report THEN result'[1].id ELSE @]

\* The first poll of a running Target records the wait before the runner can publish.
GateWaits(i) ==
  /\ gate.phase = "wait"
  /\ Open(i) /\ lock[i] # "free"  \* mutagate.mjs#gate:"worked = true; await sleep(100)"
  /\ gate' = [gate EXCEPT !.phase = "poll", !.worked = TRUE]
  /\ UNCHANGED <<content, target, result, lock, run, queued, stop, judged, edits, stops, cur, acc, cp, test, base, worker>>

\* A run still holds the target when the in-flight wait ends (mutagate.mjs#gate:"v.running && Date.now() < until", mutagate.mjs#gate:"retry < 2").
GateWaitEnds(i) ==
  /\ gate.phase \in {"wait", "poll"}
  /\ Open(i)  \* mutagate.mjs#gate:"v.running && Date.now() < until"
  /\ lock[i] # "free"  \* mutagate.mjs#gate:"v.running && Date.now() < until"
  /\ Decide(i, target[i], result[i], Kind(i))
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops, test, base>>
  /\ GateEffects

\* A final result is there (mutagate.mjs#gate:"if (v?.result) v = situation(c, key)"; in the retry loop runTarget returns it, mutagate.mjs#runTarget:"!retryable(cached)").
GateSeesResult(i) ==
  /\ gate.phase \in {"wait", "poll", "again"}
  /\ ~Open(i)  \* mutagate.mjs#gate:"v.running && Date.now() < until", mutagate.mjs#gate:"retry < 2"
  /\ gate.phase = "again" => lock[i] = "free"  \* mutagate.mjs#runTarget:"lock(targetLock"
  /\ Decide(i, target[i], result[i], Kind(i))
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops, test, base>>
  /\ GateEffects

\* The gate runs the target in the hook (mutagate.mjs#gate:"await runTarget(scoped").
GateStartsRun(i) ==
  /\ gate.phase \in {"wait", "poll", "again"}
  /\ Open(i)  \* mutagate.mjs#gate:"retry < 2"
  /\ lock[i] = "free"  \* mutagate.mjs#gate:"retry < 2", mutagate.mjs#runTarget:"lock(targetLock"
  /\ gate.retry < 2  \* mutagate.mjs#gate:"retry < 2"
  /\ StartRun(i, "gate")
  /\ gate' = [phase |-> "run", retry |-> gate.retry + 1, had |-> Kind(i) = "retry", worked |-> TRUE]
  /\ UNCHANGED <<content, target, result, queued, stop, judged, edits, stops, cur, acc, test, base, worker>>
  /\ GateEffects

\* No time is left for a run, or the last run does not fit in it (mutagate.mjs#gate:"needed = advice(scoped.budgetSec)").
GateOutOfTime(i) ==
  /\ gate.phase \in {"wait", "poll", "again"}
  /\ Open(i)  \* mutagate.mjs#gate:"retry < 2"
  /\ lock[i] = "free"  \* mutagate.mjs#gate:"retry < 2"
  /\ gate.retry < 2  \* mutagate.mjs#gate:"retry < 2"
  /\ Decide(i, target[i], result[i], Kind(i))
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops, test, base>>
  /\ GateEffects

\* Two runs are done and the result is still open (mutagate.mjs#gate:"retry < 2").
GateStopsTrying(i) ==
  /\ gate.phase = "again"
  /\ Open(i)  \* mutagate.mjs#gate:"retry < 2"
  /\ lock[i] = "free"
  /\ gate.retry = 2  \* mutagate.mjs#gate:"retry < 2"
  /\ Decide(i, target[i], result[i], Kind(i))
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops, test, base>>
  /\ GateEffects

\* Another run took the target after the gate's run (mutagate.mjs#gate:"retry < 2").
GateFindsBusy(i) ==
  /\ gate.phase = "again"
  /\ Open(i)  \* mutagate.mjs#gate:"retry < 2"
  /\ lock[i] # "free"  \* mutagate.mjs#gate:"retry < 2"
  /\ Decide(i, target[i], result[i], Kind(i))
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops, test, base>>
  /\ GateEffects

\* The gate's run publishes, and the gate judges the returned result with no new fingerprint (mutagate.mjs#gate:"await runTarget(scoped").
\* An error with one attempt goes round the retry loop.
GateRunPublishes(i, o) ==
  /\ run[i].by = "gate"
  /\ run[i].phase = "measured"
  /\ Fresh(i)  \* mutagate.mjs#publish:"now === fp && unwritten"
  /\ result' = At(result, i, NewResult(i, o))
  /\ lock' = At(lock, i, "free")
  /\ run' = At(run, i, NoRun)
  /\ IF NewResult(i, o).status = "error" /\ NewResult(i, o).attempts < 2
     THEN /\ target' = At(target, i, Published(i, o))
          /\ gate' = [gate EXCEPT !.phase = "again"]
          /\ UNCHANGED <<stop, judged, cur, acc, worker>>
     ELSE Decide(i, Published(i, o), NewResult(i, o), View(Published(i, o), NewResult(i, o)))
  /\ UNCHANGED <<content, queued, edits, stops, test, base>>
  /\ GateEffects

\* The files changed in both attempts: runTarget returns null (mutagate.mjs#runTarget:"if (published) return identify", mutagate.mjs#gate:"await runTarget(scoped").
GateRunGivesUp(i) ==
  /\ run[i].by = "gate"
  /\ run[i].phase = "measured"
  /\ ~Fresh(i)  \* mutagate.mjs#publish:"now === fp && unwritten"
  /\ run[i].attempt = 2  \* mutagate.mjs#runTarget:"attempt < 2"
  /\ lock' = At(lock, i, "free")
  /\ run' = At(run, i, NoRun)
  /\ IF gate.had /\ Usable(i)  \* mutagate.mjs#gate:"await runTarget(scoped"
     THEN gate' = [gate EXCEPT !.phase = "again"] /\ UNCHANGED <<target, stop, judged, cur, acc, worker>>
     ELSE Decide(i, target[i], NoResult, "pending")
  /\ UNCHANGED <<content, result, queued, edits, stops, test, base>>
  /\ GateEffects

\* The gate deadline kills the run: nothing is published, and the target is pending (mutagate.mjs#execute:"killed && clipped", mutagate.mjs#invalidate).
GateRunClipped(i) ==
  /\ run[i].by = "gate"
  /\ run[i].phase \in {"started", "measured"}
  /\ lock' = At(lock, i, "free")
  /\ run' = At(run, i, NoRun)
  /\ Decide(i, [target[i] EXCEPT !.resultGeneration = 0], NoResult, "pending")
  /\ UNCHANGED <<content, result, queued, edits, stops, test, base>>
  /\ GateEffects

----------------------------------------------------------------------------
\* Copilot root calls. The watchdog allows with progress, and exits the gate process
\* (copilot.cjs#watchdog:"deadline: true", mutagate.mjs#main:"if (r.deadline)").
Watchdog ==
  /\ Copilot
  /\ gate.phase # "idle"
  /\ gate' = IdleGate
  /\ stop' = "warned"
  /\ judged' = At(judged, 1, [judged[1] EXCEPT !.kind = "deadline"])
  /\ lock' = IF lock[1] = "gate" THEN At(lock, 1, "free") ELSE lock
  /\ run' = IF lock[1] = "gate" THEN At(run, 1, NoRun) ELSE run
  /\ UNCHANGED <<target, result, content, queued, edits, stops, cur, acc, cp, test, base, worker>>

\* Queuing and delivery are separate state writes (copilot.cjs#queue:"s.outbox.push", copilot.cjs#drain:"updateState(c, s =>").
HandlerQueues ==
  /\ Copilot
  /\ \E id \in cp.toQueue :
       LET current == id = result[1].id /\ target[1].resultGeneration = target[1].generation
           pass == View(target[1], result[1]) = "pass"
       IN cp' = [cp EXCEPT !.toQueue = @ \ {id}, !.outbox = IF current THEN (IF pass THEN 0 ELSE id) ELSE @,
                 !.reported = IF current /\ pass THEN 0 ELSE @]
  /\ UNCHANGED <<content, target, result, lock, run, queued, gate, stop, judged, edits, stops, cur, acc, test, base, worker>>

\* copilot.cjs#drain:"fp = t && fingerprint(c, t, undefined, scope)" takes the snapshot before acquiring the lock.
\* eligible records the pre-lock check; drain checks again under the lock.
DrainChecks ==
  /\ Copilot
  /\ Working /\ cp.outbox # 0
  /\ cp' = [cp EXCEPT !.drain = cp.outbox,
            !.eligible = Usable(1) /\ result[1].id = cp.outbox /\ View(target[1], result[1]) # "pass", !.fp = content[1]]
  /\ UNCHANGED <<content, target, result, lock, run, queued, gate, stop, judged, edits, stops, cur, acc, test, base, worker>>

\* copilot.cjs#drain:"loadResult(c, e.key, s.targets[e.key], k.fp, false, k.scope)" checks the current Result inside the lock.
DrainSends ==
  /\ Copilot
  /\ cp.drain # 0
  /\ LET same == cp.drain = cp.outbox
         current == result[1].id = cp.drain /\ View(target[1], result[1]) # "pass"
                    /\ target[1].fingerprint = cp.fp /\ target[1].resultGeneration = target[1].generation
         send == same /\ cp.eligible /\ current /\ cp.reported # cp.drain
     IN cp' = [cp EXCEPT !.drain = 0, !.eligible = FALSE, !.fp = None, !.outbox = IF same THEN 0 ELSE @,
               !.reported = IF send THEN cp.drain ELSE @, !.sent = @ \/ send,
               !.stale = @ \/ (send /\ (result[1].id # cp.drain \/ View(target[1], result[1]) = "pass" \/ target[1].generation # target[1].resultGeneration))]
  /\ UNCHANGED <<content, target, result, lock, run, queued, gate, stop, judged, edits, stops, cur, acc, test, base, worker>>

\* The already launched CLI can retry during drain (mutagate.mjs#main:"await runTarget").
CliStarts ==
  /\ Copilot
  /\ stop \in {"working", "blocked"}
  /\ cp.cli < MaxCli /\ target[1].registered /\ Open(1) /\ lock[1] = "free"
  /\ StartRun(1, "cli")
  /\ cp' = [cp EXCEPT !.cli = @ + 1]
  /\ UNCHANGED <<content, target, result, queued, gate, stop, judged, edits, stops, cur, acc, test, base, worker>>

\* The detached worker runs a pending Target (mutagate.mjs#main:"cmd === 'worker'", mutagate.mjs#schedule:"detached").
WorkerWakes ==
  /\ Copilot
  /\ cp.worker /\ lock[1] = "free"
  /\ IF Kind(1) = "pending" THEN StartRun(1, "worker") ELSE UNCHANGED <<lock, run>>
  /\ cp' = [cp EXCEPT !.worker = FALSE]
  /\ UNCHANGED <<content, target, result, queued, gate, stop, judged, edits, stops, cur, acc, test, base, worker>>

\* stop_hook_active comes from the harness. A new chain resets both the stored and observed counts
\* (copilot.cjs#agentStop:"p.stop_hook_active", mutagate.mjs#claimBlock:"s.stopStreak = streak + 1").
StartStop ==
  /\ AskStop /\ UNCHANGED <<cur, acc>>
  /\ UNCHANGED cp \/ (Copilot /\ cp' = [cp EXCEPT !.streak = 0, !.inRow = 0])

\* A pass clears the Delivered report (mutagate.mjs#publish:"deliver(s, key, null)").
BackgroundPublish(i, o) ==
  /\ HandlerPublishes(i, o) /\ UNCHANGED <<cur, acc>>
  /\ IF ~Copilot THEN UNCHANGED cp ELSE
     cp' = [cp EXCEPT !.reported = IF o \in {"pass", "fewer"} THEN 0 ELSE @,
             !.toQueue = IF run[i].by # "handler" THEN @ ELSE @ \cup {result'[i].id}]

Next ==
  \/ \E i \in Targets : WriteTest(i) \/ ShellWriteTest(i) \/ EditTarget(i) \/ OutsideEdit(i)
  \/ OtherWrite
  \/ StartStop
  \/ \E i \in Targets :
       \/ WorkerStarts(i) \/ WorkerQuits(i)
       \/ RunnerMeasures(i) \/ RunStartsOver(i) \/ HandlerStarts(i) \/ HandlerSkips(i) \/ HandlerGivesUp(i)
       \/ \E o \in Outcomes : BackgroundPublish(i, o)
  \/ GateWaits(cur) \/ GateWaitEnds(cur) \/ GateSeesResult(cur) \/ GateStartsRun(cur) \/ GateOutOfTime(cur)
  \/ GateStopsTrying(cur) \/ GateFindsBusy(cur) \/ GateRunGivesUp(cur) \/ GateRunClipped(cur)
  \/ \E o \in Outcomes : GateRunPublishes(cur, o)
  \/ Watchdog \/ HandlerQueues \/ DrainChecks \/ DrainSends \/ CliStarts \/ WorkerWakes

Spec == Init /\ [][Next]_vars

PassAtAnswer(i) == judged[i].kind = "pass" /\ judged[i].ranOn = content[i]
SilentStopMeansPassOnTheseFiles ==
  stop = "allowed" => \A i \in Targets : Wrote(i) => PassAtAnswer(i)
BaseLimit(i) == ~target[i].registered /\ test[i] # None
                /\ (base.at = "never" \/ (base.at = "stop" /\ test[i] = base.test[i]))
SilentStopMeansPassOrBaseLimit ==
  stop = "allowed" => \A i \in Targets : Wrote(i) => PassAtAnswer(i) \/ BaseLimit(i)
UsableResultIsOfTheseFiles == \A i \in Targets : Usable(i) => result[i].ranOn = content[i]
BelowBlocksBeforeStop == \A i \in Targets :
  (stop = "warned" /\ judged[i].kind = "below" /\ ~judged[i].limited) => target[i].belowBlocks > 0
BlocksAreBounded == \A i \in Targets :
  target[i].belowBlocks <= MaxRounds /\ target[i].dropBlocks <= 1 /\ target[i].allBlocks <= MaxRounds + 3
  /\ target[i].allBlocks <= target[i].belowBlocks + target[i].dropBlocks + (IF target[i].pendingBlocked THEN 1 ELSE 0) + (IF target[i].errorBlocked THEN 1 ELSE 0)
DroppedBlocksBeforeStop == \A i \in Targets :
  (stop \in {"allowed", "warned"} /\ judged[i].kind # "deadline" /\ ~judged[i].limited /\ judged[i].dropDue) => target[i].dropBlocks > 0
GoalNeverBlocksDrop == ~(stop = "blocked" /\ target[1].dropBlocks > 0)
DrainSendsNoReplacedReport == ~cp.stale
StreakBounded == cp.inRow <= StreakCap

WorkerOnlyWithMark == \A i \in Targets :
  /\ target[i].found => ~queued[i]
  /\ run[i].by = "foundWorker" => run[i].marked
  /\ ~result[i].late

GoalNeverStopsClean == ~(stop = "allowed" /\ SilentStopMeansPassOnTheseFiles
                        /\ target[NumTargets].registered)
GoalNeverLimited == ~(stop = "warned" /\ judged[1].limited /\ judged[1].kind = "below")
GoalNeverDrains == ~cp.sent
GoalNeverRunsWorker == lock[1] # "worker"
=============================================================================
