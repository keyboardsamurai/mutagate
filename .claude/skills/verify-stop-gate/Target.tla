------------------------------- MODULE Target -------------------------------
\* One target of one Claude Code session in mutagate, mode gate, default maxRounds.
\* Code: scripts/mutagate.mjs, scripts/harness.cjs and scripts/base.cjs. Line numbers are at the sync commit in SKILL.md.
\* Each action is one step that the code does without a gap that matters here; SKILL.md lists the merged gaps.
EXTENDS Integers

CONSTANTS MaxEdits, MaxStops, MaxRounds,
          Revert,   \* TRUE: an edit can restore bytes that an earlier fingerprint saw. FALSE: each edit makes new bytes.
          LateBase  \* FALSE: SessionStart wrote the Session base. TRUE: no base at the start (CLI-only use, hooks installed in the
                    \* session, an OpenCode resume), or never one (no Git repo, a Git error: fails open).

VARIABLES
  content,  \* the bytes of the target's input files now, as one value; fingerprint() hashes them (mutagate.mjs:247-251)
  target,   \* s.targets[key] of the session state (mutagate.mjs:361-365); blocks counts below blocks (mutagate.mjs:662-663);
            \* belowBlocks and allBlocks are ghost counts of the below blocks and of every block
  result,   \* the result file (mutagate.mjs:597-598); ranOn is a ghost: the bytes that the runner measured; late is a ghost: a worker
            \* published it with no found mark
  lock,     \* the holder of the target lock (mutagate.mjs:544)
  run,      \* the runTarget call that holds the lock (mutagate.mjs:543-615); marked is a ghost: a run of the worker had the mark when
            \* this attempt started (TRUE for other runs)
  queued,   \* a newer async PostToolUse --mutate handler waits for quiet (mutagate.mjs:807-817)
  worker,   \* a worker that the root Stop started for a target with the found mark waits to run it (mutagate.mjs:705, 1024-1037)
  gate,     \* the gate call of the Stop hook (mutagate.mjs:671-723)
  stop,     \* what the last Stop hook told the agent (harness.cjs:33)
  judged,   \* ghost: what the gate judged when it answered
  edits,    \* every write to the input files so far; runTarget's stat keys (inputs.cjs stamp) change with each one
  stops,
  test,     \* the bytes of the test file while it has no Registration; None: no file, or it has a Registration, after which the scan
            \* skips it (mutagate.mjs:310) and the model forgets its bytes
  base      \* the Session base (<data>/base/<session>.json): at "start" (SessionStart, mutagate.mjs:740), "stop" (recorded by a Stop,
            \* mutagate.mjs:304), "none" (not yet) or "never"; test: the bytes of the test file that it saw (base.cjs:60)

vars == <<content, target, result, lock, run, queued, worker, gate, stop, judged, edits, stops, test, base>>

None == -1  \* no bytes, no fingerprint
NextContent(c) == IF Revert THEN 1 - c ELSE c + 1
NoRun == [by |-> "none", phase |-> "idle", generation |-> 0, fp |-> None, stamp |-> 0, ranOn |-> None,
          attempt |-> 0, cachedAttempts |-> 0, cachedFp |-> None, marked |-> TRUE]
NoResult == [status |-> "none", attempts |-> 0, agentCaused |-> FALSE, ranOn |-> None, late |-> FALSE]
IdleGate == [phase |-> "idle", retry |-> 0, had |-> FALSE]

Init ==
  /\ content = 0
  /\ target = [registered |-> FALSE, generation |-> 0, resultGeneration |-> 0, fingerprint |-> None, found |-> FALSE,
               blocks |-> 0, pendingBlocked |-> FALSE, errorBlocked |-> FALSE, belowBlocks |-> 0, allBlocks |-> 0]
  /\ result = NoResult
  /\ lock = "free"
  /\ run = NoRun
  /\ queued = FALSE
  /\ worker = FALSE
  /\ gate = IdleGate
  /\ stop = "working"
  /\ judged = [kind |-> "none", ranOn |-> None, content |-> None]
  /\ edits = 0
  /\ stops = 0
  /\ test = None
  /\ base \in IF LateBase THEN {[at |-> "none", test |-> None], [at |-> "never", test |-> None]} ELSE {[at |-> "start", test |-> None]}

\* loadResult, mutagate.mjs:619-627. resultGeneration 0 is null.
Usable == /\ target.registered
          /\ result.status # "none"
          /\ target.resultGeneration = target.generation
          /\ target.fingerprint = content
\* retryable, mutagate.mjs:617
Retryable == result.status = "error" /\ result.attempts < 2
\* verdict, mutagate.mjs:632-637
Kind == IF ~Usable THEN "pending" ELSE IF Retryable THEN "retry" ELSE result.status
Open == Kind \in {"pending", "retry"}  \* mutagate.mjs:683
\* The agent can act: no Stop hook runs, and the last Stop did not let it stop.
Working == gate.phase = "idle" /\ stop \in {"working", "blocked"}
\* The agent wrote a test in this session, with a hook call or without one.
Wrote == target.registered \/ test # None
\* base.cjs changed (base.cjs:98-108): the test file exists, and the base did not see these bytes (a file that the base did not see counts).
ChangedInSession == test # None /\ base.at \in {"start", "stop"} /\ test # base.test

----------------------------------------------------------------------------
\* The agent

\* PostToolUse on the test file. register keeps the generation when the tests are the same (mutagate.mjs:355-364). The write
\* clears the found mark (764, 364): the --mutate handler of this write runs the target.
WriteTest ==
  /\ Working
  /\ edits < MaxEdits
  /\ content' = NextContent(content)
  /\ target' = IF target.registered THEN [target EXCEPT !.found = FALSE] ELSE [target EXCEPT !.registered = TRUE, !.generation = 1, !.found = FALSE]
  /\ queued' = TRUE
  /\ stop' = "working"
  /\ edits' = edits + 1
  /\ test' = None
  /\ UNCHANGED <<result, lock, run, gate, judged, stops, base, worker>>

\* PostToolUse on the target file (mutagate.mjs:764-774). Each hooked write clears the found mark (764): its --mutate handler runs
\* each stale target.
EditTarget ==
  /\ Working
  /\ target.registered  \* mutagate.mjs:769
  /\ edits < MaxEdits
  /\ content' = NextContent(content)
  /\ target' = [target EXCEPT !.generation = @ + 1, !.found = FALSE]
  /\ queued' = TRUE
  /\ stop' = "working"
  /\ edits' = edits + 1
  /\ UNCHANGED <<result, lock, run, gate, judged, stops, test, base, worker>>

\* PostToolUse on a file outside the target's inputs (README.md): no generation (769), and its bytes and stat keys are not in the
\* fingerprint (inputs.cjs:102), but the write clears the found mark (764), and its --mutate handler looks at each stale target.
OtherWrite ==
  /\ Working
  /\ target.registered  \* mutagate.mjs:756: with no target the write does nothing here
  /\ target' = [target EXCEPT !.found = FALSE]
  /\ queued' = TRUE
  /\ stop' = "working"
  /\ UNCHANGED <<content, result, lock, run, gate, judged, edits, stops, test, base, worker>>

\* The files change with no hook call in this session: a shell command, another agent or a person.
OutsideEdit ==
  /\ stop \in {"working", "blocked"}
  /\ target.registered
  /\ edits < MaxEdits
  /\ content' = NextContent(content)
  /\ edits' = edits + 1
  /\ UNCHANGED <<target, result, lock, run, queued, gate, stop, judged, stops, test, base, worker>>

\* A shell command or a generator of the agent writes the test file: no hook call, so no Registration.
\* A write to a test that has a Registration is OutsideEdit.
ShellWriteTest ==
  /\ stop \in {"working", "blocked"}
  /\ ~target.registered
  /\ edits < MaxEdits
  /\ test' = IF test = None THEN 0 ELSE NextContent(test)
  /\ content' = NextContent(content)
  /\ edits' = edits + 1
  /\ UNCHANGED <<target, result, lock, run, queued, gate, stop, judged, stops, base, worker>>

\* The root Stop hook (harness.cjs:33) calls rootGate (mutagate.mjs:329-333): discover, then the gate in the same step.
\* discover (mutagate.mjs:302-324): with no base, it records one and registers nothing (304); else it registers each test changed in the
\* session that has no Registration (306-318), as PostToolUse does but with no --mutate handler (queued stays) and with the found mark
\* (318, 364): the gate starts a worker for it when it is pending (Decide). No Target: the gate has nothing to judge and gives no output (mutagate.mjs:679, 718-722), so the agent
\* stops with no message.
AskStop ==
  /\ Working
  /\ stops < MaxStops
  /\ LET rec == base.at = "none"
         found == ~rec /\ ChangedInSession /\ ~target.registered
         t == IF found THEN [target EXCEPT !.registered = TRUE, !.generation = 1, !.found = TRUE] ELSE target
     IN /\ base' = IF rec THEN [at |-> "stop", test |-> test] ELSE base
        /\ target' = t
        /\ test' = IF found THEN None ELSE test
        /\ IF t.registered
           THEN /\ gate' = [phase |-> "wait", retry |-> 0, had |-> FALSE]
                /\ UNCHANGED <<stop, judged>>
           ELSE /\ stop' = "allowed"
                /\ judged' = [kind |-> "none", ranOn |-> None, content |-> content]
                /\ UNCHANGED gate
  /\ stops' = stops + 1
  /\ UNCHANGED <<content, result, lock, run, queued, edits, worker>>

----------------------------------------------------------------------------
\* runTarget

\* The lock is taken, then the stat keys and the fingerprint (mutagate.mjs:544-556).
StartRun(by) ==
  /\ lock' = by
  /\ run' = [by |-> by, phase |-> "started", generation |-> target.generation, fp |-> content, stamp |-> edits,
             ranOn |-> None, attempt |-> 1,
             cachedAttempts |-> IF Usable /\ result.status = "error" THEN result.attempts ELSE 0,
             cachedFp |-> target.fingerprint, marked |-> (by # "worker" \/ target.found)]

\* The runner reads the files some time after runTarget took the fingerprint (mutagate.mjs:556, 570-573).
RunnerMeasures ==
  /\ run.phase = "started"
  /\ run' = [run EXCEPT !.phase = "measured", !.ranOn = content]
  /\ UNCHANGED <<content, target, result, lock, queued, gate, stop, judged, edits, stops, test, base, worker>>

\* The publish check: the generation, the fingerprint and the stat keys are the same as at the start (mutagate.mjs:593-596).
\* A write that restores the bytes still changes the stat keys.
Fresh == target.generation = run.generation /\ content = run.fp /\ edits = run.stamp
\* A run of the worker (marked, mutagate.mjs:1035) also needs the found mark (596).
Publishable == Fresh /\ (run.by = "worker" => target.found)

Outcomes == {"pass", "below", "errorAgent", "errorInfra"}
NewResult(o) ==
  [status |-> IF o \in {"pass", "below"} THEN o ELSE "error",
   attempts |-> IF o \in {"pass", "below"} THEN 0
                ELSE IF run.cachedAttempts > 0 /\ run.cachedFp = run.fp THEN run.cachedAttempts + 1 ELSE 1,  \* mutagate.mjs:589
   agentCaused |-> o = "errorAgent",
   ranOn |-> run.ranOn,
   late |-> FALSE]
Published == [target EXCEPT !.fingerprint = run.fp, !.resultGeneration = run.generation]  \* mutagate.mjs:600-601

\* The files changed during attempt 1: the result is not published, and runTarget runs again (mutagate.mjs:550-556).
RunStartsOver ==
  /\ run.phase = "measured"
  /\ ~Publishable  \* mutagate.mjs:596
  /\ run.attempt = 1  \* mutagate.mjs:550
  /\ run.by = "handler" => ~queued  \* settle, mutagate.mjs:552, 810
  /\ run.by = "worker" => target.found  \* the settle of a worker with --found, mutagate.mjs:552, 1035
  /\ run' = [run EXCEPT !.phase = "started", !.generation = target.generation, !.fp = content, !.stamp = edits,
                        !.ranOn = None, !.attempt = 2, !.marked = (run.by # "worker" \/ target.found)]
  /\ UNCHANGED <<content, target, result, lock, queued, gate, stop, judged, edits, stops, test, base, worker>>

----------------------------------------------------------------------------
\* The async PostToolUse --mutate handler

HandlerStarts ==
  /\ queued
  /\ Kind = "pending"  \* mutagate.mjs:819
  /\ lock = "free"  \* mutagate.mjs:544
  /\ StartRun("handler")
  /\ queued' = FALSE
  /\ UNCHANGED <<content, target, result, gate, stop, judged, edits, stops, test, base, worker>>

HandlerSkips ==
  /\ queued
  /\ Kind # "pending"  \* mutagate.mjs:819
  /\ queued' = FALSE
  /\ UNCHANGED <<content, target, result, lock, run, gate, stop, judged, edits, stops, test, base, worker>>

HandlerPublishes(o) ==
  /\ run.by \in {"handler", "worker"}
  /\ run.phase = "measured"
  /\ Publishable  \* mutagate.mjs:596
  /\ result' = [NewResult(o) EXCEPT !.late = (run.by = "worker" /\ ~target.found)]
  /\ target' = Published
  /\ lock' = "free"
  /\ run' = NoRun
  /\ UNCHANGED <<content, queued, gate, stop, judged, edits, stops, test, base, worker>>

HandlerGivesUp ==
  /\ run.by \in {"handler", "worker"}
  /\ run.phase = "measured"
  /\ ~Publishable  \* mutagate.mjs:596
  /\ run.attempt = 2 \/ (IF run.by = "handler" THEN queued ELSE ~target.found)  \* mutagate.mjs:550, 552
  /\ lock' = "free"
  /\ run' = NoRun
  /\ UNCHANGED <<content, target, result, queued, gate, stop, judged, edits, stops, test, base, worker>>

\* The worker of the root Stop (mutagate.mjs:1024-1037): after its wait it runs the target when the target is pending and has the found
\* mark (1034-1035); its run publishes and gives up as the run of a handler (HandlerPublishes, HandlerGivesUp), and publishes only
\* while the mark is there (Publishable).
WorkerStarts ==
  /\ worker
  /\ Kind = "pending"  \* mutagate.mjs:1034
  /\ target.found  \* mutagate.mjs:1034
  /\ lock = "free"  \* mutagate.mjs:544
  /\ StartRun("worker")
  /\ worker' = FALSE
  /\ UNCHANGED <<content, target, result, queued, gate, stop, judged, edits, stops, test, base>>

WorkerQuits ==
  /\ worker
  /\ Kind # "pending" \/ ~target.found  \* mutagate.mjs:1034
  /\ worker' = FALSE
  /\ UNCHANGED <<content, target, result, lock, run, queued, gate, stop, judged, edits, stops, test, base>>

----------------------------------------------------------------------------
\* The gate

\* verdict's obligation that can block, and its one-time flag (mutagate.mjs:634-635)
Obligation(k, r) == IF k = "pending" THEN "pending"
                    ELSE IF k \in {"error", "retry"} /\ r.agentCaused THEN "error"
                    ELSE IF k = "below" THEN "below" ELSE "none"
\* claimBlock, mutagate.mjs:661: a one-time block only checks its flag; only a below block checks the rounds.
Claims(t, o) == /\ o # "none"
                /\ o = "below" => t.blocks < MaxRounds
                /\ o = "pending" => ~t.pendingBlocked
                /\ o = "error" => ~t.errorBlocked
\* The gate answers on target record t, result r and verdict kind k (mutagate.mjs:711-716).
\* A pass has obligation none: no block and no warning, so the Stop hook writes nothing (harness.cjs:33).
\* A pending target with the found mark that no run holds gets a worker (rootGate passes schedulePending 'found', mutagate.mjs:330, 705).
\* No other run holds the lock: it is free, or the gate's own run releases it in this step. A target with no mark gets no worker:
\* the --mutate handler of the hooked write that cleared the mark runs it.
Decide(t, r, k) ==
  LET o == Obligation(k, r) IN
  /\ worker' = (worker \/ (k = "pending" /\ t.found /\ lock \in {"free", "gate"}))
  /\ UNCHANGED queued
  /\ target' = IF Claims(t, o)
               THEN [t EXCEPT !.blocks = @ + (IF o = "below" THEN 1 ELSE 0),  \* mutagate.mjs:662-663
                              !.pendingBlocked = @ \/ o = "pending",
                              !.errorBlocked = @ \/ o = "error",
                              !.belowBlocks = @ + (IF o = "below" THEN 1 ELSE 0),
                              !.allBlocks = @ + 1]
               ELSE t
  /\ stop' = IF Claims(t, o) THEN "blocked" ELSE IF k = "pass" THEN "allowed" ELSE "warned"
  /\ judged' = [kind |-> k, ranOn |-> r.ranOn, content |-> content]
  /\ gate' = IdleGate

\* A run still holds the target when the in-flight wait ends (mutagate.mjs:686-687, 693).
GateWaitEnds ==
  /\ gate.phase = "wait"
  /\ Open  \* mutagate.mjs:687
  /\ lock # "free"  \* mutagate.mjs:687
  /\ Decide(target, result, Kind)
  /\ UNCHANGED <<content, result, lock, run, edits, stops, test, base>>

\* A final result is there (mutagate.mjs:682, 692; in the retry loop runTarget returns it, mutagate.mjs:548-549).
GateSeesResult ==
  /\ gate.phase \in {"wait", "again"}
  /\ ~Open  \* mutagate.mjs:685, 693
  /\ gate.phase = "again" => lock = "free"  \* mutagate.mjs:544
  /\ Decide(target, result, Kind)
  /\ UNCHANGED <<content, result, lock, run, edits, stops, test, base>>

\* The gate runs the target in the hook (mutagate.mjs:693-699).
GateStartsRun ==
  /\ gate.phase \in {"wait", "again"}
  /\ Open  \* mutagate.mjs:693
  /\ lock = "free"  \* mutagate.mjs:691, 544
  /\ gate.retry < 2  \* mutagate.mjs:693
  /\ StartRun("gate")
  /\ gate' = [phase |-> "run", retry |-> gate.retry + 1, had |-> Kind = "retry"]
  /\ UNCHANGED <<content, target, result, queued, stop, judged, edits, stops, test, base, worker>>

\* No time is left for a run, or the last run does not fit in it (mutagate.mjs:691, 697-698).
GateOutOfTime ==
  /\ gate.phase \in {"wait", "again"}
  /\ Open  \* mutagate.mjs:693
  /\ lock = "free"  \* mutagate.mjs:693
  /\ gate.retry < 2  \* mutagate.mjs:693
  /\ Decide(target, result, Kind)
  /\ UNCHANGED <<content, result, lock, run, edits, stops, test, base>>

\* Two runs are done and the result is still open (mutagate.mjs:693).
GateStopsTrying ==
  /\ gate.phase = "again"
  /\ Open  \* mutagate.mjs:693
  /\ lock = "free"
  /\ gate.retry = 2  \* mutagate.mjs:693
  /\ Decide(target, result, Kind)
  /\ UNCHANGED <<content, result, lock, run, edits, stops, test, base>>

\* Another run took the target after the gate's run (mutagate.mjs:693).
GateFindsBusy ==
  /\ gate.phase = "again"
  /\ Open  \* mutagate.mjs:693
  /\ lock # "free"  \* mutagate.mjs:693
  /\ Decide(target, result, Kind)
  /\ UNCHANGED <<content, result, lock, run, edits, stops, test, base>>

\* The gate's run publishes, and the gate judges the returned result with no new fingerprint (mutagate.mjs:699-701).
\* An error with one attempt goes round the retry loop.
GateRunPublishes(o) ==
  /\ run.by = "gate"
  /\ run.phase = "measured"
  /\ Fresh  \* mutagate.mjs:596
  /\ result' = NewResult(o)
  /\ lock' = "free"
  /\ run' = NoRun
  /\ IF NewResult(o).status = "error" /\ NewResult(o).attempts < 2
     THEN /\ target' = Published
          /\ gate' = [gate EXCEPT !.phase = "again"]
          /\ UNCHANGED <<stop, judged, queued, worker>>
     ELSE Decide(Published, NewResult(o), NewResult(o).status)
  /\ UNCHANGED <<content, edits, stops, test, base>>

\* The files changed in both attempts: runTarget returns null (mutagate.mjs:613, 701-702).
GateRunGivesUp ==
  /\ run.by = "gate"
  /\ run.phase = "measured"
  /\ ~Fresh  \* mutagate.mjs:596
  /\ run.attempt = 2  \* mutagate.mjs:550
  /\ lock' = "free"
  /\ run' = NoRun
  /\ IF gate.had /\ Usable  \* mutagate.mjs:701
     THEN gate' = [gate EXCEPT !.phase = "again"] /\ UNCHANGED <<target, stop, judged, queued, worker>>
     ELSE Decide(target, NoResult, "pending")
  /\ UNCHANGED <<content, result, edits, stops, test, base>>

\* The gate deadline kills the run: nothing is published, and the target is pending (mutagate.mjs:579-580, 702).
GateRunClipped ==
  /\ run.by = "gate"
  /\ run.phase \in {"started", "measured"}
  /\ lock' = "free"
  /\ run' = NoRun
  /\ Decide([target EXCEPT !.resultGeneration = 0], NoResult, "pending")
  /\ UNCHANGED <<content, result, edits, stops, test, base>>

----------------------------------------------------------------------------
Agent == WriteTest \/ ShellWriteTest \/ EditTarget \/ OtherWrite \/ OutsideEdit \/ AskStop
System == \/ RunnerMeasures \/ RunStartsOver
          \/ HandlerStarts \/ HandlerSkips \/ HandlerGivesUp \/ WorkerStarts \/ WorkerQuits
          \/ \E o \in Outcomes : HandlerPublishes(o)
          \/ GateWaitEnds \/ GateSeesResult \/ GateStartsRun \/ GateOutOfTime
          \/ GateStopsTrying \/ GateFindsBusy \/ GateRunGivesUp \/ GateRunClipped
          \/ \E o \in Outcomes : GateRunPublishes(o)
Next == Agent \/ System
Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
\* P1. After the agent wrote a test (with an edit tool or a shell command), it never stops without a message unless the target has a
\* passing result that was measured on the tests and the code as they were when the gate answered.
\* Harm: the agent stops on a weak test with no word from mutagate. Code: gate (mutagate.mjs:671-723) and the publish check of runTarget (mutagate.mjs:555-556, 593-596).
SilentStopMeansPassOnTheseFiles ==
  stop = "allowed" /\ Wrote => judged.kind = "pass" /\ judged.ranOn = judged.content

\* L1, a stated limit (ADR-0029): with no Session base there is no scan. The first Stop records the base and registers nothing, and a
\* test that has the bytes the base saw is not an obligation until it changes again. With no Git repo, or a Git error, there is never a
\* base (fails open). Under LateBase, P1 breaks only there: this is P1 with exactly that exception.
BaseLimit == ~target.registered /\ (base.at = "never" \/ (base.at = "stop" /\ test = base.test))
SilentStopMeansPassOrBaseLimit ==
  stop = "allowed" /\ Wrote => (judged.kind = "pass" /\ judged.ranOn = judged.content) \/ BaseLimit

\* P2. A result that the gate can use was measured on the tests and the code as they are now.
\* Harm: status, check and the gate show a score that belongs to other file contents. Code: runTarget (mutagate.mjs:556, 593-596) and loadResult (mutagate.mjs:619-627).
UsableResultIsOfTheseFiles ==
  Usable => result.ranOn = content

\* P3. The agent never stops on a score below the threshold that the gate never blocked it for. Code: claimBlock (mutagate.mjs:657-667).
BelowBlocksBeforeStop ==
  (stop = "warned" /\ judged.kind = "below") => target.belowBlocks > 0

\* P4. The gate blocks the agent at most maxRounds times for one target on a low score, and at most maxRounds + 2 times in all
\* (the pending and the failing-tests block, once each). Code: claimBlock (mutagate.mjs:661-663).
BlocksAreBounded ==
  /\ target.belowBlocks <= MaxRounds
  /\ target.allBlocks <= MaxRounds + 2

\* P5. A worker of the root Stop never starts a run, and never publishes, after a hooked write, also one of a file outside the target:
\* the --mutate handler of that write runs it and sends the survivors. Harm: the worker publishes first, the handler finds a fresh
\* Result and sends nothing. Code: the hooked write clears the mark (mutagate.mjs:764), the worker checks it before each run and before
\* the second attempt (1034-1035), and its run publishes only while the mark is there (596).
\* found => ~queued: no hooked write since the mark was set. run.marked and result.late: the ghosts of the two checks.
WorkerOnlyWithMark ==
  /\ target.found => ~queued
  /\ run.by = "worker" => run.marked
  /\ ~result.late

\* Goal, expected to break: the agent can stop without a message on a pass of the files as they are.
\* Its counterexample shows that the model reaches a clean stop, so P1 is not true only because no stop happens.
GoalNeverStopsClean ==
  ~(stop = "allowed" /\ judged.kind = "pass" /\ judged.ranOn = judged.content)
=============================================================================
