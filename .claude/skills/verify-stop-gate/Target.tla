------------------------------- MODULE Target -------------------------------
\* Registered Targets of one Claude Code or Copilot session in mutagate, mode gate, default maxRounds.
\* Code: scripts/mutagate.mjs and scripts/harness.cjs. The comments cite the code by anchors (SKILL.md).
\* Each action is one step that the code does without a gap that matters here; SKILL.md lists the merged gaps.
EXTENDS Integers

CONSTANTS NumTargets, Copilot, StreakCap, MaxCli, MaxEdits, MaxStops, MaxRounds,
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
  stops, cur, acc, cp

vars == <<content, target, result, lock, run, queued, gate, stop, judged, edits, stops, cur, acc, cp>>

Targets == 1..NumTargets
At(f, i, v) == [f EXCEPT ![i] = v]
None == -1  \* no bytes, no fingerprint
NextContent(c) == IF Revert THEN 1 - c ELSE c + 1
NoRun == [by |-> "none", phase |-> "idle", generation |-> 0, fp |-> None, stamp |-> 0, ranOn |-> None,
          attempt |-> 0, cachedAttempts |-> 0, cachedFp |-> None]
NoResult == [id |-> 0, status |-> "none", attempts |-> 0, agentCaused |-> FALSE, ranOn |-> None]
IdleGate == [phase |-> "idle", retry |-> 0, had |-> FALSE]

Init ==
  /\ content = [i \in Targets |-> 0]
  /\ target = [i \in Targets |-> [registered |-> FALSE, generation |-> 0, resultGeneration |-> 0, fingerprint |-> None,
               blocks |-> 0, pendingBlocked |-> FALSE, errorBlocked |-> FALSE, belowBlocks |-> 0, allBlocks |-> 0]]
  /\ result = [i \in Targets |-> NoResult]
  /\ lock = [i \in Targets |-> "free"]
  /\ run = [i \in Targets |-> NoRun]
  /\ queued = [i \in Targets |-> FALSE]
  /\ gate = IdleGate
  /\ stop = "working"
  /\ judged = [i \in Targets |-> [kind |-> "none", ranOn |-> None, content |-> None, limited |-> FALSE]]
  /\ edits = [i \in Targets |-> 0]
  /\ stops = 0
  /\ cur = 1
  /\ acc = "allowed"
  /\ cp = [streak |-> 0, inRow |-> 0, worker |-> FALSE, cli |-> 0, toQueue |-> 0,
            outbox |-> 0, reported |-> 0, drain |-> 0, eligible |-> FALSE, fp |-> None, stale |-> FALSE, sent |-> FALSE]

\* loadResult, mutagate.mjs#loadResult. resultGeneration 0 is null.
Usable(i) == /\ target[i].registered
          /\ result[i].status # "none"
          /\ target[i].resultGeneration = target[i].generation
          /\ target[i].fingerprint = content[i]
\* retryable, mutagate.mjs#retryable
Retryable(i) == result[i].status = "error" /\ result[i].attempts < 2
\* verdict, mutagate.mjs#verdict:"pendingBlocked"
Kind(i) == IF ~Usable(i) THEN "pending" ELSE IF Retryable(i) THEN "retry" ELSE result[i].status
Open(i) == Kind(i) \in {"pending", "retry"}  \* mutagate.mjs#situation:"open:"
\* The agent can act: no Stop hook runs, and the last Stop did not let it stop.
Working == cp.drain = 0 /\ gate.phase = "idle" /\ stop \in {"working", "blocked"}

----------------------------------------------------------------------------
\* The agent

\* PostToolUse on the test file. register keeps the generation when the tests are the same (mutagate.mjs#register:"same =").
CanEdit == edits[1] + (IF NumTargets = 2 THEN edits[2] ELSE 0) < MaxEdits

CanWrite(i) == Working \/ (NumTargets = 2 /\ gate.phase # "idle" /\ target[i].registered)

WriteTest(i) ==
  /\ CanWrite(i)
  /\ i = 1 \/ target[1].registered  \* IDs follow insertion order.
  /\ CanEdit
  /\ content' = At(content, i, NextContent(content[i]))
  /\ target' = At(target, i, IF target[i].registered THEN target[i] ELSE [target[i] EXCEPT !.registered = TRUE, !.generation = 1])
  /\ queued' = [u \in Targets |-> u = i \/ target[u].registered]
  /\ stop' = IF gate.phase = "idle" THEN "working" ELSE stop
  /\ edits' = At(edits, i, edits[i] + 1)
  /\ UNCHANGED <<result, lock, run, gate, judged, stops>>
  /\ UNCHANGED <<cur, acc, cp>>

\* PostToolUse on the target file (mutagate.mjs#recordWrite:"bump(t)").
EditTarget(i) ==
  /\ CanWrite(i)
  /\ target[i].registered  \* mutagate.mjs#recordWrite:"paths.includes(t.file)"
  /\ CanEdit
  /\ content' = At(content, i, NextContent(content[i]))
  /\ target' = At(target, i, [target[i] EXCEPT !.generation = @ + 1])
  /\ queued' = [u \in Targets |-> u = i \/ target[u].registered]
  /\ stop' = IF gate.phase = "idle" THEN "working" ELSE stop
  /\ edits' = At(edits, i, edits[i] + 1)
  /\ UNCHANGED <<result, lock, run, gate, judged, stops>>
  /\ UNCHANGED <<cur, acc, cp>>

\* The files change with no hook call in this session: a shell command, another agent or a person.
OutsideEdit(i) ==
  /\ stop \in {"working", "blocked"}
  /\ target[i].registered
  /\ CanEdit
  /\ content' = At(content, i, NextContent(content[i]))
  /\ edits' = At(edits, i, edits[i] + 1)
  /\ UNCHANGED <<target, result, lock, run, queued, gate, stop, judged, stops>>
  /\ UNCHANGED <<cur, acc, cp>>

\* The Stop hook starts the gate (harness.cjs#stop).
AskStop(i) ==
  /\ Working
  /\ target[i].registered
  /\ i = 1
  /\ stops < MaxStops
  /\ gate' = [phase |-> "wait", retry |-> 0, had |-> FALSE]
  /\ stops' = stops + 1
  /\ UNCHANGED <<content, target, result, lock, run, queued, stop, judged, edits>>

----------------------------------------------------------------------------
\* runTarget

\* The lock is taken, then the stat keys and the fingerprint (mutagate.mjs#runTarget:"lock(targetLock", mutagate.mjs#runTarget:"seen = stamp").
StartRun(i, by) ==
  /\ lock' = At(lock, i, by)
  /\ run' = At(run, i, [by |-> by, phase |-> "started", generation |-> target[i].generation, fp |-> content[i], stamp |-> edits[i],
             ranOn |-> None, attempt |-> 1,
             cachedAttempts |-> IF Usable(i) /\ result[i].status = "error" THEN result[i].attempts ELSE 0,
             cachedFp |-> target[i].fingerprint])

\* The runner reads the files some time after runTarget took the fingerprint (mutagate.mjs#runTarget:"seen = stamp", mutagate.mjs#execute:"classify").
RunnerMeasures(i) ==
  /\ run[i].phase = "started"
  /\ run' = At(run, i, [run[i] EXCEPT !.phase = "measured", !.ranOn = content[i]])
  /\ UNCHANGED <<content, target, result, lock, queued, gate, stop, judged, edits, stops>>
  /\ UNCHANGED <<cur, acc, cp>>

\* The publish check: the generation, the fingerprint and the stat keys are the same as at the start (mutagate.mjs#publish:"now === fp && unwritten").
\* A write that restores the bytes still changes the stat keys.
Fresh(i) == target[i].generation = run[i].generation /\ content[i] = run[i].fp /\ edits[i] = run[i].stamp

Outcomes == {"pass", "below", "errorAgent", "errorInfra"}
NewResult(i, o) ==
  [id |-> IF Copilot THEN result[i].id + 1 ELSE 0, status |-> IF o \in {"pass", "below"} THEN o ELSE "error",
   attempts |-> IF o \in {"pass", "below"} THEN 0
                ELSE IF run[i].cachedAttempts > 0 /\ run[i].cachedFp = run[i].fp THEN run[i].cachedAttempts + 1 ELSE 1,  \* mutagate.mjs#runTarget:"cached.attempts"
   agentCaused |-> o = "errorAgent",
   ranOn |-> run[i].ranOn]
Published(i) == [target[i] EXCEPT !.fingerprint = run[i].fp, !.resultGeneration = run[i].generation]  \* mutagate.mjs#publish:"resultGeneration ="

\* The files changed during attempt 1: the result is not published, and runTarget runs again (mutagate.mjs#runTarget:"attempt < 2").
RunStartsOver(i) ==
  /\ run[i].phase = "measured"
  /\ ~Fresh(i)  \* mutagate.mjs#publish:"now === fp && unwritten"
  /\ run[i].attempt = 1  \* mutagate.mjs#runTarget:"attempt < 2"
  /\ run[i].by = "handler" => ~queued[i]  \* settle, mutagate.mjs#runTarget:"c.settle", mutagate.mjs#handleHook:"const settle"
  /\ run' = At(run, i, [run[i] EXCEPT !.phase = "started", !.generation = target[i].generation, !.fp = content[i], !.stamp = edits[i],
                        !.ranOn = None, !.attempt = 2])
  /\ UNCHANGED <<content, target, result, lock, queued, gate, stop, judged, edits, stops>>
  /\ UNCHANGED <<cur, acc, cp>>

----------------------------------------------------------------------------
\* The async PostToolUse --mutate handler

HandlerStarts(i) ==
  /\ queued[i]
  /\ Kind(i) = "pending"  \* mutagate.mjs#handleHook:"const v = situation(c, key)"
  /\ lock[i] = "free"  \* mutagate.mjs#runTarget:"lock(targetLock"
  /\ StartRun(i, "handler")
  /\ queued' = At(queued, i, FALSE)
  /\ UNCHANGED <<content, target, result, gate, stop, judged, edits, stops>>
  /\ UNCHANGED <<cur, acc, cp>>

HandlerSkips(i) ==
  /\ queued[i]
  /\ Kind(i) # "pending"  \* mutagate.mjs#handleHook:"const v = situation(c, key)"
  /\ queued' = At(queued, i, FALSE)
  /\ UNCHANGED <<content, target, result, lock, run, gate, stop, judged, edits, stops>>
  /\ UNCHANGED <<cur, acc, cp>>

HandlerPublishes(i, o) ==
  /\ run[i].by \in {"handler", "worker", "cli"}
  /\ run[i].phase = "measured"
  /\ Fresh(i)  \* mutagate.mjs#publish:"now === fp && unwritten"
  /\ result' = At(result, i, NewResult(i, o))
  /\ target' = At(target, i, Published(i))
  /\ lock' = At(lock, i, "free")
  /\ run' = At(run, i, NoRun)
  /\ UNCHANGED <<content, queued, gate, stop, judged, edits, stops>>

HandlerGivesUp(i) ==
  /\ run[i].by \in {"handler", "worker", "cli"}
  /\ run[i].phase = "measured"
  /\ ~Fresh(i)  \* mutagate.mjs#publish:"now === fp && unwritten"
  /\ run[i].attempt = 2 \/ (run[i].by = "handler" /\ queued[i])  \* mutagate.mjs#runTarget:"attempt < 2", mutagate.mjs#runTarget:"c.settle"
  /\ lock' = At(lock, i, "free")
  /\ run' = At(run, i, NoRun)
  /\ UNCHANGED <<content, target, result, queued, gate, stop, judged, edits, stops>>
  /\ UNCHANGED <<cur, acc, cp>>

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
Decide(i, t, r, k) ==
  LET o == Obligation(k, r)
      limited == Copilot /\ cp.streak >= StreakCap
      claim == Claims(t, o) /\ ~limited
      answer == IF claim \/ acc = "blocked" THEN "blocked"
                ELSE IF k # "pass" \/ acc = "warned" THEN "warned" ELSE "allowed"
      more == i < NumTargets /\ target[NumTargets].registered
      \* Insertion order and the early pass recheck: mutagate.mjs#gate:"of targets", mutagate.mjs#gate:"for (const key of passes)".
      revisit == i = 2 /\ answer = "allowed"
      firstBelow == revisit /\ Kind(1) = "below" /\ Claims(target[1], "below") /\ ~limited
      recheck == i = 1 \/ Kind(1) = "pass"
      claimed == At(target, i, IF claim
               THEN [t EXCEPT !.blocks = @ + (IF o = "below" THEN 1 ELSE 0),  \* mutagate.mjs#claimBlock:"t.blocks++"
                              !.pendingBlocked = @ \/ o = "pending",
                              !.errorBlocked = @ \/ o = "error",
                              !.belowBlocks = @ + (IF o = "below" THEN 1 ELSE 0),
                              !.allBlocks = @ + 1]
               ELSE t)
  IN
  /\ target' = IF firstBelow THEN [claimed EXCEPT ![1].blocks = @ + 1,
                         ![1].belowBlocks = @ + 1, ![1].allBlocks = @ + 1] ELSE claimed
  /\ cur' = IF more THEN i + 1 ELSE 1
  /\ acc' = IF more THEN answer ELSE "allowed"
  /\ stop' = IF more THEN stop ELSE IF firstBelow THEN "blocked" ELSE IF answer = "allowed" /\ ~recheck THEN "warned" ELSE answer
  /\ judged' = [u \in Targets |-> IF u = i THEN [kind |-> k, ranOn |-> r.ranOn, content |-> content[i], limited |-> limited]
                ELSE IF revisit /\ u < i THEN [judged[u] EXCEPT !.content = content[u], !.kind = Kind(u),
                         !.ranOn = IF Kind(u) = "pass" THEN result[u].ranOn ELSE @] ELSE judged[u]]
  /\ gate' = IF more THEN [IdleGate EXCEPT !.phase = "wait"] ELSE IdleGate

\* Report delivery after a successful claim precedes the next gate call (mutagate.mjs#reached:"if (text || pass)").
\* Schedule only when pending without a runner (mutagate.mjs#gate:"if (schedulePending").
GateEffects ==
  IF ~Copilot THEN UNCHANGED cp ELSE
  LET answered == gate'.phase = "idle"
      claim == answered /\ stop' = "blocked"
      pending == answered /\ judged'[1].kind = "pending" /\ lock'[1] = "free"
      pass == result'[1].status = "pass" /\ (result'[1].id # result[1].id \/ (answered /\ judged'[1].kind = "pass"))
      report == claim /\ judged'[1].kind # "pending"
  IN cp' = [cp EXCEPT !.streak = IF claim THEN @ + 1 ELSE @,
                      !.inRow = IF claim THEN @ + 1 ELSE @,
                      !.worker = @ \/ pending,
                      !.outbox = IF report /\ @ = result'[1].id THEN 0 ELSE @,
                      !.reported = IF pass THEN 0 ELSE IF report THEN result'[1].id ELSE @]

\* A run still holds the target when the in-flight wait ends (mutagate.mjs#gate:"v.running && Date.now() < until", mutagate.mjs#gate:"retry < 2").
GateWaitEnds(i) ==
  /\ gate.phase = "wait"
  /\ Open(i)  \* mutagate.mjs#gate:"v.running && Date.now() < until"
  /\ lock[i] # "free"  \* mutagate.mjs#gate:"v.running && Date.now() < until"
  /\ Decide(i, target[i], result[i], Kind(i))
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops>>
  /\ GateEffects

\* A final result is there (mutagate.mjs#gate:"if (v?.result) v = situation(c, key)"; in the retry loop runTarget returns it, mutagate.mjs#runTarget:"!retryable(cached)").
GateSeesResult(i) ==
  /\ gate.phase \in {"wait", "again"}
  /\ ~Open(i)  \* mutagate.mjs#gate:"v.running && Date.now() < until", mutagate.mjs#gate:"retry < 2"
  /\ gate.phase = "again" => lock[i] = "free"  \* mutagate.mjs#runTarget:"lock(targetLock"
  /\ Decide(i, target[i], result[i], Kind(i))
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops>>
  /\ GateEffects

\* The gate runs the target in the hook (mutagate.mjs#gate:"await runTarget(scoped").
GateStartsRun(i) ==
  /\ gate.phase \in {"wait", "again"}
  /\ Open(i)  \* mutagate.mjs#gate:"retry < 2"
  /\ lock[i] = "free"  \* mutagate.mjs#gate:"retry < 2", mutagate.mjs#runTarget:"lock(targetLock"
  /\ gate.retry < 2  \* mutagate.mjs#gate:"retry < 2"
  /\ StartRun(i, "gate")
  /\ gate' = [phase |-> "run", retry |-> gate.retry + 1, had |-> Kind(i) = "retry"]
  /\ UNCHANGED <<content, target, result, queued, stop, judged, edits, stops, cur, acc>>
  /\ GateEffects

\* No time is left for a run, or the last run does not fit in it (mutagate.mjs#gate:"needed = advice(scoped.budgetSec)").
GateOutOfTime(i) ==
  /\ gate.phase \in {"wait", "again"}
  /\ Open(i)  \* mutagate.mjs#gate:"retry < 2"
  /\ lock[i] = "free"  \* mutagate.mjs#gate:"retry < 2"
  /\ gate.retry < 2  \* mutagate.mjs#gate:"retry < 2"
  /\ Decide(i, target[i], result[i], Kind(i))
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops>>
  /\ GateEffects

\* Two runs are done and the result is still open (mutagate.mjs#gate:"retry < 2").
GateStopsTrying(i) ==
  /\ gate.phase = "again"
  /\ Open(i)  \* mutagate.mjs#gate:"retry < 2"
  /\ lock[i] = "free"
  /\ gate.retry = 2  \* mutagate.mjs#gate:"retry < 2"
  /\ Decide(i, target[i], result[i], Kind(i))
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops>>
  /\ GateEffects

\* Another run took the target after the gate's run (mutagate.mjs#gate:"retry < 2").
GateFindsBusy(i) ==
  /\ gate.phase = "again"
  /\ Open(i)  \* mutagate.mjs#gate:"retry < 2"
  /\ lock[i] # "free"  \* mutagate.mjs#gate:"retry < 2"
  /\ Decide(i, target[i], result[i], Kind(i))
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops>>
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
     THEN /\ target' = At(target, i, Published(i))
          /\ gate' = [gate EXCEPT !.phase = "again"]
          /\ UNCHANGED <<stop, judged, cur, acc>>
     ELSE Decide(i, Published(i), NewResult(i, o), NewResult(i, o).status)
  /\ UNCHANGED <<content, queued, edits, stops>>
  /\ GateEffects

\* The files changed in both attempts: runTarget returns null (mutagate.mjs#runTarget:"if (published) return result", mutagate.mjs#gate:"await runTarget(scoped").
GateRunGivesUp(i) ==
  /\ run[i].by = "gate"
  /\ run[i].phase = "measured"
  /\ ~Fresh(i)  \* mutagate.mjs#publish:"now === fp && unwritten"
  /\ run[i].attempt = 2  \* mutagate.mjs#runTarget:"attempt < 2"
  /\ lock' = At(lock, i, "free")
  /\ run' = At(run, i, NoRun)
  /\ IF gate.had /\ Usable(i)  \* mutagate.mjs#gate:"await runTarget(scoped"
     THEN gate' = [gate EXCEPT !.phase = "again"] /\ UNCHANGED <<target, stop, judged, cur, acc>>
     ELSE Decide(i, target[i], NoResult, "pending")
  /\ UNCHANGED <<content, result, queued, edits, stops>>
  /\ GateEffects

\* The gate deadline kills the run: nothing is published, and the target is pending (mutagate.mjs#execute:"killed && clipped", mutagate.mjs#invalidate).
GateRunClipped(i) ==
  /\ run[i].by = "gate"
  /\ run[i].phase \in {"started", "measured"}
  /\ lock' = At(lock, i, "free")
  /\ run' = At(run, i, NoRun)
  /\ Decide(i, [target[i] EXCEPT !.resultGeneration = 0], NoResult, "pending")
  /\ UNCHANGED <<content, result, queued, edits, stops>>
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
  /\ UNCHANGED <<target, result, content, queued, edits, stops, cur, acc, cp>>

\* Queuing and delivery are separate state writes (copilot.cjs#queue:"s.outbox.push", copilot.cjs#drain:"return updateState").
HandlerQueues ==
  /\ Copilot
  /\ cp.toQueue # 0
  /\ cp' = [cp EXCEPT !.outbox = IF cp.toQueue > 0 THEN cp.toQueue ELSE 0,
            !.reported = IF cp.toQueue < 0 THEN 0 ELSE @, !.toQueue = 0]
  /\ UNCHANGED <<content, target, result, lock, run, queued, gate, stop, judged, edits, stops, cur, acc>>

\* copilot.cjs#drain:"fp = t && fingerprint(c, t)" takes the snapshot before acquiring the lock.
\* eligible records the pre-lock check; drain checks again under the lock.
DrainChecks ==
  /\ Copilot
  /\ Working /\ cp.outbox # 0
  /\ cp' = [cp EXCEPT !.drain = cp.outbox,
            !.eligible = Usable(1) /\ result[1].id = cp.outbox /\ result[1].status # "pass", !.fp = content[1]]
  /\ UNCHANGED <<content, target, result, lock, run, queued, gate, stop, judged, edits, stops, cur, acc>>

\* copilot.cjs#drain:"loadResult(c, e.key, s.targets[e.key], k.fp)" checks the current Result inside the lock.
DrainSends ==
  /\ Copilot
  /\ cp.drain # 0
  /\ LET same == cp.drain = cp.outbox
         current == result[1].id = cp.drain /\ result[1].status # "pass"
                    /\ target[1].fingerprint = cp.fp /\ target[1].resultGeneration = target[1].generation
         send == same /\ cp.eligible /\ current /\ cp.reported # cp.drain
     IN cp' = [cp EXCEPT !.drain = 0, !.eligible = FALSE, !.fp = None, !.outbox = IF same THEN 0 ELSE @,
               !.reported = IF send THEN cp.drain ELSE @, !.sent = @ \/ send,
               !.stale = @ \/ (send /\ (result[1].id # cp.drain \/ result[1].status = "pass"))]
  /\ UNCHANGED <<content, target, result, lock, run, queued, gate, stop, judged, edits, stops, cur, acc>>

\* The already launched CLI can retry during drain (mutagate.mjs#main:"await runTarget").
CliStarts ==
  /\ Copilot
  /\ stop \in {"working", "blocked"}
  /\ cp.cli < MaxCli /\ target[1].registered /\ Open(1) /\ lock[1] = "free"
  /\ StartRun(1, "cli")
  /\ cp' = [cp EXCEPT !.cli = @ + 1]
  /\ UNCHANGED <<content, target, result, queued, gate, stop, judged, edits, stops, cur, acc>>

\* The detached worker runs a pending Target (mutagate.mjs#main:"cmd === 'worker'", mutagate.mjs#schedule:"detached").
WorkerWakes ==
  /\ Copilot
  /\ cp.worker /\ lock[1] = "free"
  /\ IF Kind(1) = "pending" THEN StartRun(1, "worker") ELSE UNCHANGED <<lock, run>>
  /\ cp' = [cp EXCEPT !.worker = FALSE]
  /\ UNCHANGED <<content, target, result, queued, gate, stop, judged, edits, stops, cur, acc>>

\* stop_hook_active comes from the harness. A new chain resets both the stored and observed counts
\* (copilot.cjs#agentStop:"p.stop_hook_active", mutagate.mjs#claimBlock:"s.stopStreak = streak + 1").
StartStop ==
  /\ AskStop(1) /\ UNCHANGED <<cur, acc>>
  /\ UNCHANGED cp \/ (Copilot /\ cp' = [cp EXCEPT !.streak = 0, !.inRow = 0])

\* A pass clears the Delivered report (mutagate.mjs#publish:"deliver(s, key, null)").
BackgroundPublish(i, o) ==
  /\ HandlerPublishes(i, o) /\ UNCHANGED <<cur, acc>>
  /\ IF ~Copilot THEN UNCHANGED cp ELSE
     cp' = [cp EXCEPT !.reported = IF o = "pass" THEN 0 ELSE @,
             !.toQueue = IF run[i].by # "handler" THEN @ ELSE IF o = "pass" THEN -1 ELSE result'[i].id]

Next ==
  \/ \E i \in Targets : WriteTest(i) \/ EditTarget(i) \/ OutsideEdit(i)
  \/ StartStop
  \/ \E i \in Targets :
       \/ RunnerMeasures(i) \/ RunStartsOver(i) \/ HandlerStarts(i) \/ HandlerSkips(i) \/ HandlerGivesUp(i)
       \/ \E o \in Outcomes : BackgroundPublish(i, o)
  \/ GateWaitEnds(cur) \/ GateSeesResult(cur) \/ GateStartsRun(cur) \/ GateOutOfTime(cur)
  \/ GateStopsTrying(cur) \/ GateFindsBusy(cur) \/ GateRunGivesUp(cur) \/ GateRunClipped(cur)
  \/ \E o \in Outcomes : GateRunPublishes(cur, o)
  \/ Watchdog \/ HandlerQueues \/ DrainChecks \/ DrainSends \/ CliStarts \/ WorkerWakes

Spec == Init /\ [][Next]_vars

SilentStopMeansPassOnTheseFiles ==
  stop = "allowed" => \A i \in Targets : target[i].registered =>
                       judged[i].kind = "pass" /\ judged[i].ranOn = judged[i].content
UsableResultIsOfTheseFiles == \A i \in Targets : Usable(i) => result[i].ranOn = content[i]
BelowBlocksBeforeStop == \A i \in Targets :
  (stop = "warned" /\ judged[i].kind = "below" /\ ~judged[i].limited) => target[i].belowBlocks > 0
BlocksAreBounded == \A i \in Targets :
  target[i].belowBlocks <= MaxRounds /\ target[i].allBlocks <= MaxRounds + 2
DrainSendsNoReplacedReport == ~cp.stale
StreakBounded == cp.inRow <= StreakCap

GoalNeverStopsClean == ~(stop = "allowed" /\ SilentStopMeansPassOnTheseFiles
                        /\ target[NumTargets].registered)
GoalNeverLimited == ~(stop = "warned" /\ judged[1].limited /\ judged[1].kind = "below")
GoalNeverDrains == ~cp.sent
GoalNeverRunsWorker == lock[1] # "worker"
=============================================================================
