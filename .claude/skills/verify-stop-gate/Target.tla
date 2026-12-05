------------------------------- MODULE Target -------------------------------
\* One target of one Claude Code session in mutagate, mode gate, default maxRounds.
\* Code: scripts/mutagate.mjs and scripts/harness.cjs. The comments cite the code by anchors (SKILL.md).
\* Each action is one step that the code does without a gap that matters here; SKILL.md lists the merged gaps.
EXTENDS Integers

CONSTANTS MaxEdits, MaxStops, MaxRounds,
          Revert  \* TRUE: an edit can restore bytes that an earlier fingerprint saw. FALSE: each edit makes new bytes.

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
  stops

vars == <<content, target, result, lock, run, queued, gate, stop, judged, edits, stops>>

None == -1  \* no bytes, no fingerprint
NextContent(c) == IF Revert THEN 1 - c ELSE c + 1
NoRun == [by |-> "none", phase |-> "idle", generation |-> 0, fp |-> None, stamp |-> 0, ranOn |-> None,
          attempt |-> 0, cachedAttempts |-> 0, cachedFp |-> None]
NoResult == [status |-> "none", attempts |-> 0, agentCaused |-> FALSE, ranOn |-> None]
IdleGate == [phase |-> "idle", retry |-> 0, had |-> FALSE]

Init ==
  /\ content = 0
  /\ target = [registered |-> FALSE, generation |-> 0, resultGeneration |-> 0, fingerprint |-> None,
               blocks |-> 0, pendingBlocked |-> FALSE, errorBlocked |-> FALSE, belowBlocks |-> 0, allBlocks |-> 0]
  /\ result = NoResult
  /\ lock = "free"
  /\ run = NoRun
  /\ queued = FALSE
  /\ gate = IdleGate
  /\ stop = "working"
  /\ judged = [kind |-> "none", ranOn |-> None, content |-> None]
  /\ edits = 0
  /\ stops = 0

\* loadResult, mutagate.mjs#loadResult. resultGeneration 0 is null.
Usable == /\ target.registered
          /\ result.status # "none"
          /\ target.resultGeneration = target.generation
          /\ target.fingerprint = content
\* retryable, mutagate.mjs#retryable
Retryable == result.status = "error" /\ result.attempts < 2
\* verdict, mutagate.mjs#verdict:"pendingBlocked"
Kind == IF ~Usable THEN "pending" ELSE IF Retryable THEN "retry" ELSE result.status
Open == Kind \in {"pending", "retry"}  \* mutagate.mjs#situation:"open:"
\* The agent can act: no Stop hook runs, and the last Stop did not let it stop.
Working == gate.phase = "idle" /\ stop \in {"working", "blocked"}

----------------------------------------------------------------------------
\* The agent

\* PostToolUse on the test file. register keeps the generation when the tests are the same (mutagate.mjs#register:"same =").
WriteTest ==
  /\ Working
  /\ edits < MaxEdits
  /\ content' = NextContent(content)
  /\ target' = IF target.registered THEN target ELSE [target EXCEPT !.registered = TRUE, !.generation = 1]
  /\ queued' = TRUE
  /\ stop' = "working"
  /\ edits' = edits + 1
  /\ UNCHANGED <<result, lock, run, gate, judged, stops>>

\* PostToolUse on the target file (mutagate.mjs#recordWrite:"bump(t)").
EditTarget ==
  /\ Working
  /\ target.registered  \* mutagate.mjs#recordWrite:"paths.includes(t.file)"
  /\ edits < MaxEdits
  /\ content' = NextContent(content)
  /\ target' = [target EXCEPT !.generation = @ + 1]
  /\ queued' = TRUE
  /\ stop' = "working"
  /\ edits' = edits + 1
  /\ UNCHANGED <<result, lock, run, gate, judged, stops>>

\* The files change with no hook call in this session: a shell command, another agent or a person.
OutsideEdit ==
  /\ stop \in {"working", "blocked"}
  /\ target.registered
  /\ edits < MaxEdits
  /\ content' = NextContent(content)
  /\ edits' = edits + 1
  /\ UNCHANGED <<target, result, lock, run, queued, gate, stop, judged, stops>>

\* The Stop hook starts the gate (harness.cjs#stop).
AskStop ==
  /\ Working
  /\ target.registered
  /\ stops < MaxStops
  /\ gate' = [phase |-> "wait", retry |-> 0, had |-> FALSE]
  /\ stops' = stops + 1
  /\ UNCHANGED <<content, target, result, lock, run, queued, stop, judged, edits>>

----------------------------------------------------------------------------
\* runTarget

\* The lock is taken, then the stat keys and the fingerprint (mutagate.mjs#runTarget:"lock(targetLock", mutagate.mjs#runTarget:"seen = stamp").
StartRun(by) ==
  /\ lock' = by
  /\ run' = [by |-> by, phase |-> "started", generation |-> target.generation, fp |-> content, stamp |-> edits,
             ranOn |-> None, attempt |-> 1,
             cachedAttempts |-> IF Usable /\ result.status = "error" THEN result.attempts ELSE 0,
             cachedFp |-> target.fingerprint]

\* The runner reads the files some time after runTarget took the fingerprint (mutagate.mjs#runTarget:"seen = stamp", mutagate.mjs#execute:"classify").
RunnerMeasures ==
  /\ run.phase = "started"
  /\ run' = [run EXCEPT !.phase = "measured", !.ranOn = content]
  /\ UNCHANGED <<content, target, result, lock, queued, gate, stop, judged, edits, stops>>

\* The publish check: the generation, the fingerprint and the stat keys are the same as at the start (mutagate.mjs#publish:"now === fp && unwritten").
\* A write that restores the bytes still changes the stat keys.
Fresh == target.generation = run.generation /\ content = run.fp /\ edits = run.stamp

Outcomes == {"pass", "below", "errorAgent", "errorInfra"}
NewResult(o) ==
  [status |-> IF o \in {"pass", "below"} THEN o ELSE "error",
   attempts |-> IF o \in {"pass", "below"} THEN 0
                ELSE IF run.cachedAttempts > 0 /\ run.cachedFp = run.fp THEN run.cachedAttempts + 1 ELSE 1,  \* mutagate.mjs#runTarget:"cached.attempts"
   agentCaused |-> o = "errorAgent",
   ranOn |-> run.ranOn]
Published == [target EXCEPT !.fingerprint = run.fp, !.resultGeneration = run.generation]  \* mutagate.mjs#publish:"resultGeneration ="

\* The files changed during attempt 1: the result is not published, and runTarget runs again (mutagate.mjs#runTarget:"attempt < 2").
RunStartsOver ==
  /\ run.phase = "measured"
  /\ ~Fresh  \* mutagate.mjs#publish:"now === fp && unwritten"
  /\ run.attempt = 1  \* mutagate.mjs#runTarget:"attempt < 2"
  /\ run.by = "handler" => ~queued  \* settle, mutagate.mjs#runTarget:"c.settle", mutagate.mjs#handleHook:"const settle"
  /\ run' = [run EXCEPT !.phase = "started", !.generation = target.generation, !.fp = content, !.stamp = edits,
                        !.ranOn = None, !.attempt = 2]
  /\ UNCHANGED <<content, target, result, lock, queued, gate, stop, judged, edits, stops>>

----------------------------------------------------------------------------
\* The async PostToolUse --mutate handler

HandlerStarts ==
  /\ queued
  /\ Kind = "pending"  \* mutagate.mjs#handleHook:"const v = situation(c, key)"
  /\ lock = "free"  \* mutagate.mjs#runTarget:"lock(targetLock"
  /\ StartRun("handler")
  /\ queued' = FALSE
  /\ UNCHANGED <<content, target, result, gate, stop, judged, edits, stops>>

HandlerSkips ==
  /\ queued
  /\ Kind # "pending"  \* mutagate.mjs#handleHook:"const v = situation(c, key)"
  /\ queued' = FALSE
  /\ UNCHANGED <<content, target, result, lock, run, gate, stop, judged, edits, stops>>

HandlerPublishes(o) ==
  /\ run.by = "handler"
  /\ run.phase = "measured"
  /\ Fresh  \* mutagate.mjs#publish:"now === fp && unwritten"
  /\ result' = NewResult(o)
  /\ target' = Published
  /\ lock' = "free"
  /\ run' = NoRun
  /\ UNCHANGED <<content, queued, gate, stop, judged, edits, stops>>

HandlerGivesUp ==
  /\ run.by = "handler"
  /\ run.phase = "measured"
  /\ ~Fresh  \* mutagate.mjs#publish:"now === fp && unwritten"
  /\ run.attempt = 2 \/ queued  \* mutagate.mjs#runTarget:"attempt < 2", mutagate.mjs#runTarget:"c.settle"
  /\ lock' = "free"
  /\ run' = NoRun
  /\ UNCHANGED <<content, target, result, queued, gate, stop, judged, edits, stops>>

----------------------------------------------------------------------------
\* The gate

\* verdict's obligation that can block, and its one-time flag (mutagate.mjs#verdict:"pendingBlocked")
Obligation(k, r) == IF k = "pending" THEN "pending"
                    ELSE IF k \in {"error", "retry"} /\ r.agentCaused THEN "error"
                    ELSE IF k = "below" THEN "below" ELSE "none"
\* claimBlock, mutagate.mjs#claimBlock:"once ? t[once] : t.blocks >= c.config.maxRounds": a one-time block only checks its flag; only a below block checks the rounds.
Claims(t, o) == /\ o # "none"
                /\ o = "below" => t.blocks < MaxRounds
                /\ o = "pending" => ~t.pendingBlocked
                /\ o = "error" => ~t.errorBlocked
\* The gate answers on target record t, result r and verdict kind k (mutagate.mjs#gate:"claimBlock(c, key, v.once").
\* A pass has obligation none: no block and no warning, so the Stop hook writes nothing (harness.cjs#stop).
Decide(t, r, k) ==
  LET o == Obligation(k, r) IN
  /\ target' = IF Claims(t, o)
               THEN [t EXCEPT !.blocks = @ + (IF o = "below" THEN 1 ELSE 0),  \* mutagate.mjs#claimBlock:"t.blocks++"
                              !.pendingBlocked = @ \/ o = "pending",
                              !.errorBlocked = @ \/ o = "error",
                              !.belowBlocks = @ + (IF o = "below" THEN 1 ELSE 0),
                              !.allBlocks = @ + 1]
               ELSE t
  /\ stop' = IF Claims(t, o) THEN "blocked" ELSE IF k = "pass" THEN "allowed" ELSE "warned"
  /\ judged' = [kind |-> k, ranOn |-> r.ranOn, content |-> content]
  /\ gate' = IdleGate

\* A run still holds the target when the in-flight wait ends (mutagate.mjs#gate:"v.running && Date.now() < until", mutagate.mjs#gate:"retry < 2").
GateWaitEnds ==
  /\ gate.phase = "wait"
  /\ Open  \* mutagate.mjs#gate:"v.running && Date.now() < until"
  /\ lock # "free"  \* mutagate.mjs#gate:"v.running && Date.now() < until"
  /\ Decide(target, result, Kind)
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops>>

\* A final result is there (mutagate.mjs#gate:"if (v?.result) v = situation(c, key)"; in the retry loop runTarget returns it, mutagate.mjs#runTarget:"!retryable(cached)").
GateSeesResult ==
  /\ gate.phase \in {"wait", "again"}
  /\ ~Open  \* mutagate.mjs#gate:"v.running && Date.now() < until", mutagate.mjs#gate:"retry < 2"
  /\ gate.phase = "again" => lock = "free"  \* mutagate.mjs#runTarget:"lock(targetLock"
  /\ Decide(target, result, Kind)
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops>>

\* The gate runs the target in the hook (mutagate.mjs#gate:"await runTarget(scoped").
GateStartsRun ==
  /\ gate.phase \in {"wait", "again"}
  /\ Open  \* mutagate.mjs#gate:"retry < 2"
  /\ lock = "free"  \* mutagate.mjs#gate:"retry < 2", mutagate.mjs#runTarget:"lock(targetLock"
  /\ gate.retry < 2  \* mutagate.mjs#gate:"retry < 2"
  /\ StartRun("gate")
  /\ gate' = [phase |-> "run", retry |-> gate.retry + 1, had |-> Kind = "retry"]
  /\ UNCHANGED <<content, target, result, queued, stop, judged, edits, stops>>

\* No time is left for a run, or the last run does not fit in it (mutagate.mjs#gate:"needed = advice(scoped.budgetSec)").
GateOutOfTime ==
  /\ gate.phase \in {"wait", "again"}
  /\ Open  \* mutagate.mjs#gate:"retry < 2"
  /\ lock = "free"  \* mutagate.mjs#gate:"retry < 2"
  /\ gate.retry < 2  \* mutagate.mjs#gate:"retry < 2"
  /\ Decide(target, result, Kind)
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops>>

\* Two runs are done and the result is still open (mutagate.mjs#gate:"retry < 2").
GateStopsTrying ==
  /\ gate.phase = "again"
  /\ Open  \* mutagate.mjs#gate:"retry < 2"
  /\ lock = "free"
  /\ gate.retry = 2  \* mutagate.mjs#gate:"retry < 2"
  /\ Decide(target, result, Kind)
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops>>

\* Another run took the target after the gate's run (mutagate.mjs#gate:"retry < 2").
GateFindsBusy ==
  /\ gate.phase = "again"
  /\ Open  \* mutagate.mjs#gate:"retry < 2"
  /\ lock # "free"  \* mutagate.mjs#gate:"retry < 2"
  /\ Decide(target, result, Kind)
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops>>

\* The gate's run publishes, and the gate judges the returned result with no new fingerprint (mutagate.mjs#gate:"await runTarget(scoped").
\* An error with one attempt goes round the retry loop.
GateRunPublishes(o) ==
  /\ run.by = "gate"
  /\ run.phase = "measured"
  /\ Fresh  \* mutagate.mjs#publish:"now === fp && unwritten"
  /\ result' = NewResult(o)
  /\ lock' = "free"
  /\ run' = NoRun
  /\ IF NewResult(o).status = "error" /\ NewResult(o).attempts < 2
     THEN /\ target' = Published
          /\ gate' = [gate EXCEPT !.phase = "again"]
          /\ UNCHANGED <<stop, judged>>
     ELSE Decide(Published, NewResult(o), NewResult(o).status)
  /\ UNCHANGED <<content, queued, edits, stops>>

\* The files changed in both attempts: runTarget returns null (mutagate.mjs#runTarget:"if (published) return result", mutagate.mjs#gate:"await runTarget(scoped").
GateRunGivesUp ==
  /\ run.by = "gate"
  /\ run.phase = "measured"
  /\ ~Fresh  \* mutagate.mjs#publish:"now === fp && unwritten"
  /\ run.attempt = 2  \* mutagate.mjs#runTarget:"attempt < 2"
  /\ lock' = "free"
  /\ run' = NoRun
  /\ IF gate.had /\ Usable  \* mutagate.mjs#gate:"await runTarget(scoped"
     THEN gate' = [gate EXCEPT !.phase = "again"] /\ UNCHANGED <<target, stop, judged>>
     ELSE Decide(target, NoResult, "pending")
  /\ UNCHANGED <<content, result, queued, edits, stops>>

\* The gate deadline kills the run: nothing is published, and the target is pending (mutagate.mjs#execute:"killed && clipped", mutagate.mjs#invalidate).
GateRunClipped ==
  /\ run.by = "gate"
  /\ run.phase \in {"started", "measured"}
  /\ lock' = "free"
  /\ run' = NoRun
  /\ Decide([target EXCEPT !.resultGeneration = 0], NoResult, "pending")
  /\ UNCHANGED <<content, result, queued, edits, stops>>

----------------------------------------------------------------------------
Agent == WriteTest \/ EditTarget \/ OutsideEdit \/ AskStop
System == \/ RunnerMeasures \/ RunStartsOver
          \/ HandlerStarts \/ HandlerSkips \/ HandlerGivesUp
          \/ \E o \in Outcomes : HandlerPublishes(o)
          \/ GateWaitEnds \/ GateSeesResult \/ GateStartsRun \/ GateOutOfTime
          \/ GateStopsTrying \/ GateFindsBusy \/ GateRunGivesUp \/ GateRunClipped
          \/ \E o \in Outcomes : GateRunPublishes(o)
Next == Agent \/ System
Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
\* P1. The agent never stops without a message unless the target has a passing result that was measured on the tests and the code as they were when the gate answered.
\* Harm: the agent stops on a weak test with no word from mutagate. Code: gate (mutagate.mjs#gate) and the publish check of runTarget (mutagate.mjs#publish:"now === fp && unwritten").
SilentStopMeansPassOnTheseFiles ==
  stop = "allowed" => judged.kind = "pass" /\ judged.ranOn = judged.content

\* P2. A result that the gate can use was measured on the tests and the code as they are now.
\* Harm: status, check and the gate show a score that belongs to other file contents. Code: runTarget (mutagate.mjs#publish:"now === fp && unwritten") and loadResult (mutagate.mjs#loadResult).
UsableResultIsOfTheseFiles ==
  Usable => result.ranOn = content

\* P3. The agent never stops on a score below the threshold that the gate never blocked it for. Code: claimBlock (mutagate.mjs#claimBlock).
BelowBlocksBeforeStop ==
  (stop = "warned" /\ judged.kind = "below") => target.belowBlocks > 0

\* P4. The gate blocks the agent at most maxRounds times for one target on a low score, and at most maxRounds + 2 times in all
\* (the pending and the failing-tests block, once each). Code: claimBlock (mutagate.mjs#claimBlock:"t.blocks++").
BlocksAreBounded ==
  /\ target.belowBlocks <= MaxRounds
  /\ target.allBlocks <= MaxRounds + 2

\* Goal, expected to break: the agent can stop without a message on a pass of the files as they are.
\* Its counterexample shows that the model reaches a clean stop, so P1 is not true only because no stop happens.
GoalNeverStopsClean ==
  ~(stop = "allowed" /\ judged.kind = "pass" /\ judged.ranOn = judged.content)
=============================================================================
