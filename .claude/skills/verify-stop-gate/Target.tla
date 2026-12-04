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
  target,   \* s.targets[key] of the session state (mutagate.mjs:349-353); blocks counts below blocks (mutagate.mjs:639-640);
            \* belowBlocks and allBlocks are ghost counts of the below blocks and of every block
  result,   \* the result file (mutagate.mjs:574-575); ranOn is a ghost: the bytes that the runner measured
  lock,     \* the holder of the target lock (mutagate.mjs:521)
  run,      \* the runTarget call that holds the lock (mutagate.mjs:520-592)
  queued,   \* a newer async PostToolUse --mutate handler waits for quiet (mutagate.mjs:780-790)
  gate,     \* the gate call of the Stop hook (mutagate.mjs:648-700)
  stop,     \* what the last Stop hook told the agent (harness.cjs:33)
  judged,   \* ghost: what the gate judged when it answered
  edits,    \* every write to the input files so far; runTarget's stat keys (inputs.cjs stamp) change with each one
  stops,
  test,     \* the bytes of the test file while it has no Registration; None: no file, or it has a Registration, after which the scan
            \* skips it (mutagate.mjs:304) and the model forgets its bytes
  base      \* the Session base (<data>/base/<session>.json): at "start" (SessionStart, mutagate.mjs:717), "stop" (recorded by a Stop,
            \* mutagate.mjs:301), "none" (not yet) or "never"; test: the bytes of the test file that it saw (base.cjs:52)

vars == <<content, target, result, lock, run, queued, gate, stop, judged, edits, stops, test, base>>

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
  /\ test = None
  /\ base \in IF LateBase THEN {[at |-> "none", test |-> None], [at |-> "never", test |-> None]} ELSE {[at |-> "start", test |-> None]}

\* loadResult, mutagate.mjs:596-604. resultGeneration 0 is null.
Usable == /\ target.registered
          /\ result.status # "none"
          /\ target.resultGeneration = target.generation
          /\ target.fingerprint = content
\* retryable, mutagate.mjs:594
Retryable == result.status = "error" /\ result.attempts < 2
\* verdict, mutagate.mjs:609-614
Kind == IF ~Usable THEN "pending" ELSE IF Retryable THEN "retry" ELSE result.status
Open == Kind \in {"pending", "retry"}  \* mutagate.mjs:660
\* The agent can act: no Stop hook runs, and the last Stop did not let it stop.
Working == gate.phase = "idle" /\ stop \in {"working", "blocked"}
\* The agent wrote a test in this session, with a hook call or without one.
Wrote == target.registered \/ test # None
\* base.cjs changed (base.cjs:75-84): the test file exists, and the base did not see these bytes (a file that the base did not see counts).
ChangedInSession == test # None /\ base.at \in {"start", "stop"} /\ test # base.test

----------------------------------------------------------------------------
\* The agent

\* PostToolUse on the test file. register keeps the generation when the tests are the same (mutagate.mjs:343-352).
WriteTest ==
  /\ Working
  /\ edits < MaxEdits
  /\ content' = NextContent(content)
  /\ target' = IF target.registered THEN target ELSE [target EXCEPT !.registered = TRUE, !.generation = 1]
  /\ queued' = TRUE
  /\ stop' = "working"
  /\ edits' = edits + 1
  /\ test' = None
  /\ UNCHANGED <<result, lock, run, gate, judged, stops, base>>

\* PostToolUse on the target file (mutagate.mjs:742-747).
EditTarget ==
  /\ Working
  /\ target.registered  \* mutagate.mjs:743
  /\ edits < MaxEdits
  /\ content' = NextContent(content)
  /\ target' = [target EXCEPT !.generation = @ + 1]
  /\ queued' = TRUE
  /\ stop' = "working"
  /\ edits' = edits + 1
  /\ UNCHANGED <<result, lock, run, gate, judged, stops, test, base>>

\* The files change with no hook call in this session: a shell command, another agent or a person.
OutsideEdit ==
  /\ stop \in {"working", "blocked"}
  /\ target.registered
  /\ edits < MaxEdits
  /\ content' = NextContent(content)
  /\ edits' = edits + 1
  /\ UNCHANGED <<target, result, lock, run, queued, gate, stop, judged, stops, test, base>>

\* A shell command or a generator of the agent writes the test file: no hook call, so no Registration.
\* A write to a test that has a Registration is OutsideEdit.
ShellWriteTest ==
  /\ stop \in {"working", "blocked"}
  /\ ~target.registered
  /\ edits < MaxEdits
  /\ test' = IF test = None THEN 0 ELSE NextContent(test)
  /\ content' = NextContent(content)
  /\ edits' = edits + 1
  /\ UNCHANGED <<target, result, lock, run, queued, gate, stop, judged, stops, base>>

\* The root Stop hook (harness.cjs:33) calls rootGate (mutagate.mjs:317-321): discover, then the gate in the same step.
\* discover (mutagate.mjs:299-315): with no base, it records one and registers nothing (301); else it registers each test changed in the
\* session that has no Registration (303-308), as PostToolUse does but with no --mutate handler (queued stays). No Target: the gate
\* has nothing to judge and gives no output (mutagate.mjs:656, 695-699), so the agent stops with no message.
AskStop ==
  /\ Working
  /\ stops < MaxStops
  /\ LET rec == base.at = "none"
         found == ~rec /\ ChangedInSession /\ ~target.registered
         t == IF found THEN [target EXCEPT !.registered = TRUE, !.generation = 1] ELSE target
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
  /\ UNCHANGED <<content, result, lock, run, queued, edits>>

----------------------------------------------------------------------------
\* runTarget

\* The lock is taken, then the stat keys and the fingerprint (mutagate.mjs:521-533).
StartRun(by) ==
  /\ lock' = by
  /\ run' = [by |-> by, phase |-> "started", generation |-> target.generation, fp |-> content, stamp |-> edits,
             ranOn |-> None, attempt |-> 1,
             cachedAttempts |-> IF Usable /\ result.status = "error" THEN result.attempts ELSE 0,
             cachedFp |-> target.fingerprint]

\* The runner reads the files some time after runTarget took the fingerprint (mutagate.mjs:533, 547-550).
RunnerMeasures ==
  /\ run.phase = "started"
  /\ run' = [run EXCEPT !.phase = "measured", !.ranOn = content]
  /\ UNCHANGED <<content, target, result, lock, queued, gate, stop, judged, edits, stops, test, base>>

\* The publish check: the generation, the fingerprint and the stat keys are the same as at the start (mutagate.mjs:570-573).
\* A write that restores the bytes still changes the stat keys.
Fresh == target.generation = run.generation /\ content = run.fp /\ edits = run.stamp

Outcomes == {"pass", "below", "errorAgent", "errorInfra"}
NewResult(o) ==
  [status |-> IF o \in {"pass", "below"} THEN o ELSE "error",
   attempts |-> IF o \in {"pass", "below"} THEN 0
                ELSE IF run.cachedAttempts > 0 /\ run.cachedFp = run.fp THEN run.cachedAttempts + 1 ELSE 1,  \* mutagate.mjs:566
   agentCaused |-> o = "errorAgent",
   ranOn |-> run.ranOn]
Published == [target EXCEPT !.fingerprint = run.fp, !.resultGeneration = run.generation]  \* mutagate.mjs:577-578

\* The files changed during attempt 1: the result is not published, and runTarget runs again (mutagate.mjs:527-533).
RunStartsOver ==
  /\ run.phase = "measured"
  /\ ~Fresh  \* mutagate.mjs:573
  /\ run.attempt = 1  \* mutagate.mjs:527
  /\ run.by = "handler" => ~queued  \* settle, mutagate.mjs:529, 783
  /\ run' = [run EXCEPT !.phase = "started", !.generation = target.generation, !.fp = content, !.stamp = edits,
                        !.ranOn = None, !.attempt = 2]
  /\ UNCHANGED <<content, target, result, lock, queued, gate, stop, judged, edits, stops, test, base>>

----------------------------------------------------------------------------
\* The async PostToolUse --mutate handler

HandlerStarts ==
  /\ queued
  /\ Kind = "pending"  \* mutagate.mjs:792
  /\ lock = "free"  \* mutagate.mjs:521
  /\ StartRun("handler")
  /\ queued' = FALSE
  /\ UNCHANGED <<content, target, result, gate, stop, judged, edits, stops, test, base>>

HandlerSkips ==
  /\ queued
  /\ Kind # "pending"  \* mutagate.mjs:792
  /\ queued' = FALSE
  /\ UNCHANGED <<content, target, result, lock, run, gate, stop, judged, edits, stops, test, base>>

HandlerPublishes(o) ==
  /\ run.by = "handler"
  /\ run.phase = "measured"
  /\ Fresh  \* mutagate.mjs:573
  /\ result' = NewResult(o)
  /\ target' = Published
  /\ lock' = "free"
  /\ run' = NoRun
  /\ UNCHANGED <<content, queued, gate, stop, judged, edits, stops, test, base>>

HandlerGivesUp ==
  /\ run.by = "handler"
  /\ run.phase = "measured"
  /\ ~Fresh  \* mutagate.mjs:573
  /\ run.attempt = 2 \/ queued  \* mutagate.mjs:527, 529
  /\ lock' = "free"
  /\ run' = NoRun
  /\ UNCHANGED <<content, target, result, queued, gate, stop, judged, edits, stops, test, base>>

----------------------------------------------------------------------------
\* The gate

\* verdict's obligation that can block, and its one-time flag (mutagate.mjs:611-612)
Obligation(k, r) == IF k = "pending" THEN "pending"
                    ELSE IF k \in {"error", "retry"} /\ r.agentCaused THEN "error"
                    ELSE IF k = "below" THEN "below" ELSE "none"
\* claimBlock, mutagate.mjs:638: a one-time block only checks its flag; only a below block checks the rounds.
Claims(t, o) == /\ o # "none"
                /\ o = "below" => t.blocks < MaxRounds
                /\ o = "pending" => ~t.pendingBlocked
                /\ o = "error" => ~t.errorBlocked
\* The gate answers on target record t, result r and verdict kind k (mutagate.mjs:688-693).
\* A pass has obligation none: no block and no warning, so the Stop hook writes nothing (harness.cjs:33).
Decide(t, r, k) ==
  LET o == Obligation(k, r) IN
  /\ target' = IF Claims(t, o)
               THEN [t EXCEPT !.blocks = @ + (IF o = "below" THEN 1 ELSE 0),  \* mutagate.mjs:639-640
                              !.pendingBlocked = @ \/ o = "pending",
                              !.errorBlocked = @ \/ o = "error",
                              !.belowBlocks = @ + (IF o = "below" THEN 1 ELSE 0),
                              !.allBlocks = @ + 1]
               ELSE t
  /\ stop' = IF Claims(t, o) THEN "blocked" ELSE IF k = "pass" THEN "allowed" ELSE "warned"
  /\ judged' = [kind |-> k, ranOn |-> r.ranOn, content |-> content]
  /\ gate' = IdleGate

\* A run still holds the target when the in-flight wait ends (mutagate.mjs:663-662, 670).
GateWaitEnds ==
  /\ gate.phase = "wait"
  /\ Open  \* mutagate.mjs:664
  /\ lock # "free"  \* mutagate.mjs:664
  /\ Decide(target, result, Kind)
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops, test, base>>

\* A final result is there (mutagate.mjs:659, 669; in the retry loop runTarget returns it, mutagate.mjs:525-526).
GateSeesResult ==
  /\ gate.phase \in {"wait", "again"}
  /\ ~Open  \* mutagate.mjs:662, 670
  /\ gate.phase = "again" => lock = "free"  \* mutagate.mjs:521
  /\ Decide(target, result, Kind)
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops, test, base>>

\* The gate runs the target in the hook (mutagate.mjs:670-676).
GateStartsRun ==
  /\ gate.phase \in {"wait", "again"}
  /\ Open  \* mutagate.mjs:670
  /\ lock = "free"  \* mutagate.mjs:668, 521
  /\ gate.retry < 2  \* mutagate.mjs:670
  /\ StartRun("gate")
  /\ gate' = [phase |-> "run", retry |-> gate.retry + 1, had |-> Kind = "retry"]
  /\ UNCHANGED <<content, target, result, queued, stop, judged, edits, stops, test, base>>

\* No time is left for a run, or the last run does not fit in it (mutagate.mjs:668, 674-675).
GateOutOfTime ==
  /\ gate.phase \in {"wait", "again"}
  /\ Open  \* mutagate.mjs:670
  /\ lock = "free"  \* mutagate.mjs:670
  /\ gate.retry < 2  \* mutagate.mjs:670
  /\ Decide(target, result, Kind)
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops, test, base>>

\* Two runs are done and the result is still open (mutagate.mjs:670).
GateStopsTrying ==
  /\ gate.phase = "again"
  /\ Open  \* mutagate.mjs:670
  /\ lock = "free"
  /\ gate.retry = 2  \* mutagate.mjs:670
  /\ Decide(target, result, Kind)
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops, test, base>>

\* Another run took the target after the gate's run (mutagate.mjs:670).
GateFindsBusy ==
  /\ gate.phase = "again"
  /\ Open  \* mutagate.mjs:670
  /\ lock # "free"  \* mutagate.mjs:670
  /\ Decide(target, result, Kind)
  /\ UNCHANGED <<content, result, lock, run, queued, edits, stops, test, base>>

\* The gate's run publishes, and the gate judges the returned result with no new fingerprint (mutagate.mjs:676-678).
\* An error with one attempt goes round the retry loop.
GateRunPublishes(o) ==
  /\ run.by = "gate"
  /\ run.phase = "measured"
  /\ Fresh  \* mutagate.mjs:573
  /\ result' = NewResult(o)
  /\ lock' = "free"
  /\ run' = NoRun
  /\ IF NewResult(o).status = "error" /\ NewResult(o).attempts < 2
     THEN /\ target' = Published
          /\ gate' = [gate EXCEPT !.phase = "again"]
          /\ UNCHANGED <<stop, judged>>
     ELSE Decide(Published, NewResult(o), NewResult(o).status)
  /\ UNCHANGED <<content, queued, edits, stops, test, base>>

\* The files changed in both attempts: runTarget returns null (mutagate.mjs:590, 678-679).
GateRunGivesUp ==
  /\ run.by = "gate"
  /\ run.phase = "measured"
  /\ ~Fresh  \* mutagate.mjs:573
  /\ run.attempt = 2  \* mutagate.mjs:527
  /\ lock' = "free"
  /\ run' = NoRun
  /\ IF gate.had /\ Usable  \* mutagate.mjs:678
     THEN gate' = [gate EXCEPT !.phase = "again"] /\ UNCHANGED <<target, stop, judged>>
     ELSE Decide(target, NoResult, "pending")
  /\ UNCHANGED <<content, result, queued, edits, stops, test, base>>

\* The gate deadline kills the run: nothing is published, and the target is pending (mutagate.mjs:556-557, 679).
GateRunClipped ==
  /\ run.by = "gate"
  /\ run.phase \in {"started", "measured"}
  /\ lock' = "free"
  /\ run' = NoRun
  /\ Decide([target EXCEPT !.resultGeneration = 0], NoResult, "pending")
  /\ UNCHANGED <<content, result, queued, edits, stops, test, base>>

----------------------------------------------------------------------------
Agent == WriteTest \/ ShellWriteTest \/ EditTarget \/ OutsideEdit \/ AskStop
System == \/ RunnerMeasures \/ RunStartsOver
          \/ HandlerStarts \/ HandlerSkips \/ HandlerGivesUp
          \/ \E o \in Outcomes : HandlerPublishes(o)
          \/ GateWaitEnds \/ GateSeesResult \/ GateStartsRun \/ GateOutOfTime
          \/ GateStopsTrying \/ GateFindsBusy \/ GateRunGivesUp \/ GateRunClipped
          \/ \E o \in Outcomes : GateRunPublishes(o)
Next == Agent \/ System
Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
\* P1. After the agent wrote a test (with an edit tool or a shell command), it never stops without a message unless the target has a
\* passing result that was measured on the tests and the code as they were when the gate answered.
\* Harm: the agent stops on a weak test with no word from mutagate. Code: gate (mutagate.mjs:648-700) and the publish check of runTarget (mutagate.mjs:532-533, 570-573).
SilentStopMeansPassOnTheseFiles ==
  stop = "allowed" /\ Wrote => judged.kind = "pass" /\ judged.ranOn = judged.content

\* L1, a stated limit (ADR-0029): with no Session base there is no scan. The first Stop records the base and registers nothing, and a
\* test that has the bytes the base saw is not an obligation until it changes again. With no Git repo, or a Git error, there is never a
\* base (fails open). Under LateBase, P1 breaks only there: this is P1 with exactly that exception.
BaseLimit == ~target.registered /\ (base.at = "never" \/ (base.at = "stop" /\ test = base.test))
SilentStopMeansPassOrBaseLimit ==
  stop = "allowed" /\ Wrote => (judged.kind = "pass" /\ judged.ranOn = judged.content) \/ BaseLimit

\* P2. A result that the gate can use was measured on the tests and the code as they are now.
\* Harm: status, check and the gate show a score that belongs to other file contents. Code: runTarget (mutagate.mjs:533, 570-573) and loadResult (mutagate.mjs:596-604).
UsableResultIsOfTheseFiles ==
  Usable => result.ranOn = content

\* P3. The agent never stops on a score below the threshold that the gate never blocked it for. Code: claimBlock (mutagate.mjs:634-644).
BelowBlocksBeforeStop ==
  (stop = "warned" /\ judged.kind = "below") => target.belowBlocks > 0

\* P4. The gate blocks the agent at most maxRounds times for one target on a low score, and at most maxRounds + 2 times in all
\* (the pending and the failing-tests block, once each). Code: claimBlock (mutagate.mjs:638-640).
BlocksAreBounded ==
  /\ target.belowBlocks <= MaxRounds
  /\ target.allBlocks <= MaxRounds + 2

\* Goal, expected to break: the agent can stop without a message on a pass of the files as they are.
\* Its counterexample shows that the model reaches a clean stop, so P1 is not true only because no stop happens.
GoalNeverStopsClean ==
  ~(stop = "allowed" /\ judged.kind = "pass" /\ judged.ranOn = judged.content)
=============================================================================
