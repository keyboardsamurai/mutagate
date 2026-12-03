-------------------------------- MODULE Lock --------------------------------
\* The cache lock of mutagate (ADR-0023): lock, breakLock, create, owner, abandoned, abandonedBreak and release in
\* scripts/mutagate.mjs, and updateState as the critical section. Line numbers are at the sync commit in SKILL.md.
\* Each process action is one syscall of that code. SKILL.md lists what the model assumes about time.
EXTENDS Integers, FiniteSets

CONSTANTS Procs,       \* processes that call updateState on one session state file at once
          MaxKills,    \* processes that a signal ends at any step (a hook timeout kill)
          MaxSleeps,   \* system sleeps: the wall clock jumps over 60 s, every process continues
          MaxFreezes,  \* times that one process stops for over 60 s while the others run (SIGSTOP, a paused VM)
          Short        \* waiters with a short budget (the prune: 0; waitLock and runTarget near their deadline)

Proc == 1..Procs
Top == 3
Level == 0..Top        \* 0: the lock file p; k: p with k times ".break" (breakLock calls itself, mutagate.mjs:138)
\* The filesystem of the cache root has hard links: create makes a lock file with its pid and token in one step
\* (mutagate.mjs:126). FALSE (check.mjs --mutants): 'wx', then the write (127), the code before the fix.
HardLinks == TRUE
\* The wait for a live pid is 15 s for every budget (mutagate.mjs:174), longer than the late heartbeat after a wake.
\* FALSE (check.mjs --mutants): Math.min(15000, budget / 2), the code before the fix of F3: a waiter in Short waits less
\* than the 10 s that a heartbeat can be late after a system sleep.
FixedWindow == TRUE
\* The wait for a live pid adds the time between two polls of one mtime, at most 1 s per poll (mutagate.mjs:172-174),
\* so a system sleep adds at most 1 s, whatever the clock. FALSE (check.mjs --mutants): now - seen.at on
\* performance.now, the code before the fix of F4. That clock counts a system sleep on macOS (and, not measured, on
\* Windows), so a wait that spans a sleep of over 60 s ends at the first stat after the wake.
Capped == TRUE

VARIABLES
  file,     \* file[k]: the lock file of level k; pid 0: no file, else the process that created it. A lock call has
            \* one token for its files of all levels (145), so the pid stands for the token too. written FALSE:
            \* created, still empty (no hard links only); old: its mtime is over 60 s before the wall clock (122)
  state,    \* the session state file, as the set of processes whose update it holds (atomic, 196)
  alive,    \* process.kill(pid, 0) succeeds (118)
  frozen,   \* the process is stopped; it takes no step
  lvl,      \* the level of the deepest lock call that the process is in
  pc,       \* pc[i][k]: where process i is in its lock call of level k
  o,        \* o[i][k]: owner as the waiter read it (171, 138)
  n,        \* n[i][k]: owner as the breaker read it again (177, 140)
  snap,     \* the state that updateState read (192)
  wrote,    \* ghost: processes whose state write happened
  froze,    \* ghost: processes that were frozen at some time
  broke,    \* ghost: a breaker removed the level 0 lock file
  deep,     \* ghost: a process had to break the lock of level Top; the model has no level above it
  watch,    \* watch[i]: what the wait of process i saw of the mtime of the level 0 file (seen, mutagate.mjs:148, 172).
            \* "stale": the mtime changed since its last stat, so its next stat starts the watch again; "fresh": it saw
            \* this mtime; "slept": it saw this mtime before a system sleep
  kills, sleeps, freezes

vars == <<file, state, alive, frozen, lvl, pc, o, n, snap, wrote, froze, broke, deep, watch, kills, sleeps, freezes>>

Missing == [pid |-> 0, written |-> FALSE, old |-> FALSE]
Gone == -1
\* owner, mutagate.mjs:121: null (Gone) for no file, {} (0) for a file with no pid and token (empty), else the pid and token
Owner(f) == IF f.pid = 0 THEN Gone ELSE IF f.written THEN f.pid ELSE 0
\* dead, mutagate.mjs:121
Dead(ow) == ow > 0 /\ ~alive[ow]
Runs(i) == i # 0 /\ alive[i] /\ ~frozen[i]
\* The process of the file runs and will touch or remove it. Not so: a level 0 file that its release left behind (160).
Tended(k) == Runs(file[k].pid) /\ ~(k = 0 /\ pc[file[k].pid][0] = "done")
\* A read of no file never breaks a lock (174, 130). Level 0, abandoned (122): the file is over 60 s old or its pid
\* is dead. A break lock, abandonedBreak (130): its pid is dead; a file with no pid (empty, no hard links only) is
\* over 60 s old.
Abandoned(k, ow) == ow # Gone /\ IF k = 0 THEN file[k].pid # 0 /\ (file[k].old \/ Dead(ow))
                                           ELSE Dead(ow) \/ (ow = 0 /\ file[k].pid # 0 /\ file[k].old)
Idle == [k \in Level |-> "idle"]
None == [k \in Level |-> Gone]

Init ==
  /\ file = [k \in Level |-> Missing]
  /\ state = {}
  /\ alive = [i \in Proc |-> TRUE]
  /\ frozen = [i \in Proc |-> FALSE]
  /\ lvl = [i \in Proc |-> 0]
  /\ pc = [i \in Proc |-> [Idle EXCEPT ![0] = "open"]]
  /\ o = [i \in Proc |-> None]
  /\ n = [i \in Proc |-> None]
  /\ snap = [i \in Proc |-> {}]
  /\ wrote = {}
  /\ froze = {}
  /\ broke = FALSE
  /\ deep = FALSE
  /\ watch = [i \in Proc |-> "stale"]
  /\ kills = 0 /\ sleeps = 0 /\ freezes = 0

At(i, k, where) == Runs(i) /\ lvl[i] = k /\ pc[i][k] = where
\* The mtime of the level 0 file changes (a new file, a write, a touch, a removal): every waiter starts its watch again
\* at its next stat (mutagate.mjs:172).
Moved(k) == watch' = IF k = 0 THEN [i \in Proc |-> "stale"] ELSE watch

----------------------------------------------------------------------------
\* lock(p, budget), mutagate.mjs:143-187, and breakLock(p), 134-142

\* The process has the lock of level k. Level 0: lock returns the release function (157) and updateState goes on.
\* Above: breakLock returns to its caller (137), a breaker (174, 138) or a release (160).
Got(i, k) ==
  IF k = 0
    THEN pc' = [pc EXCEPT ![i][0] = "read"] /\ lvl' = lvl
    ELSE /\ pc' = [pc EXCEPT ![i][k] = "held", ![i][k - 1] = IF pc[i][k - 1] = "rwait" THEN "mine" ELSE "reread"]
         /\ lvl' = [lvl EXCEPT ![i] = k - 1]

\* create, mutagate.mjs:126: fs.linkSync(mine, p) makes the file with its pid and token only when there is none, else
\* EEXIST. The lock call writes or touches its private file in the step before (152), so the mtime of the new file
\* is new; a sleep or a freeze between the two gives the state that Sleep or Age gives after this step.
Open(i) == \E k \in Level :
  /\ At(i, k, "open")
  /\ IF file[k].pid = 0
       THEN /\ file' = [file EXCEPT ![k] = [pid |-> i, written |-> HardLinks, old |-> FALSE]]
            /\ IF HardLinks THEN Got(i, k) ELSE pc' = [pc EXCEPT ![i][k] = "write"] /\ lvl' = lvl
            /\ Moved(k)
       ELSE /\ pc' = [pc EXCEPT ![i][k] = "owner"]
            /\ UNCHANGED <<file, lvl, watch>>
  /\ UNCHANGED <<state, alive, frozen, o, n, snap, wrote, froze, broke, deep, kills, sleeps, freezes>>

\* No hard links only: fs.writeFileSync(fd, body), mutagate.mjs:127, writes into the file that this call created,
\* also when another process removed it from the path.
Write(i) == \E k \in Level :
  /\ At(i, k, "write")
  /\ file' = IF file[k].pid = i THEN [file EXCEPT ![k].written = TRUE] ELSE file
  /\ IF file[k].pid = i THEN Moved(k) ELSE UNCHANGED watch
  /\ Got(i, k)
  /\ UNCHANGED <<state, alive, frozen, o, n, snap, wrote, froze, broke, deep, kills, sleeps, freezes>>

\* o = owner(p), mutagate.mjs:171; o = owner(b), 138
ReadOwner(i) == \E k \in Level :
  /\ At(i, k, "owner")
  /\ o' = [o EXCEPT ![i][k] = Owner(file[k])]
  /\ pc' = [pc EXCEPT ![i][k] = "stat"]
  /\ UNCHANGED <<file, state, alive, frozen, lvl, n, snap, wrote, froze, broke, deep, watch, kills, sleeps, freezes>>

\* No lock for now. breakLock returns null (139) down to the call of level 0. A waiter polls again or its budget
\* ends (182-184; updateState throws "session state busy", 190). A release tries again, or gives up after 1 s and
\* leaves its lock file (160).
Null(i) == \E next \in (IF pc[i][0] = "rwait" THEN {"rwait", "done"} ELSE {"open", "busy"}) :
  /\ lvl' = [lvl EXCEPT ![i] = IF next = "rwait" THEN 1 ELSE 0]
  /\ pc' = [pc EXCEPT ![i] = [Idle EXCEPT ![0] = next, ![1] = IF next = "rwait" THEN "open" ELSE "idle"]]
  /\ o' = [o EXCEPT ![i] = None]

\* Level 0: st = fs.statSync(p) and the decision to break, mutagate.mjs:171-174. A break lock: abandonedBreak, 138.
Stat(i) == \E k \in Level :
  LET \* seen.sum >= 15000, mutagate.mjs:172-174: a process that runs touches or releases its lock inside that
      \* window (SKILL.md, assumptions), so the window ends only for a file that no process tends. A waiter with
      \* less budget gets no lock, and after its budget a waiter breaks nothing (only its first try breaks the lock
      \* of a dead pid); the model lets it break as the others, which is more than the code does.
      \* Before the fix of F3 a waiter in Short also broke a file that is old while its holder runs: after a sleep
      \* (or a thaw) the heartbeat comes up to 10 s late, and its wait (half its budget) can end first.
      \* Before the fix of F4 (~Capped) a wait that saw the mtime before a sleep ended at the first stat after it.
      \* With Capped a sleep adds at most 1 s, which the window above holds (SKILL.md, assumptions), so watch decides nothing.
      \* A break lock has no window: only abandonedBreak counts.
      window == ~Tended(0) \/ (~FixedWindow /\ i \in Short /\ file[0].old) \/ (~Capped /\ watch[i] = "slept")
      break == Abandoned(k, o[i][k]) /\ (k > 0 \/ Dead(o[i][k]) \/ window)
  IN /\ At(i, k, "stat")
     /\ IF break
          THEN IF k < Top
                 THEN /\ lvl' = [lvl EXCEPT ![i] = k + 1]                        \* breakLock(p), mutagate.mjs:174, 138
                      /\ pc' = [pc EXCEPT ![i][k] = "wait", ![i][k + 1] = "open"]
                      /\ UNCHANGED <<o, deep>>
                 ELSE Null(i) /\ deep' = TRUE
          ELSE Null(i) /\ UNCHANGED deep
     /\ watch' = IF k = 0 /\ watch[i] = "stale" THEN [watch EXCEPT ![i] = "fresh"] ELSE watch \* seen, 172
     /\ UNCHANGED <<file, state, alive, frozen, n, snap, wrote, froze, broke, kills, sleeps, freezes>>

\* n = owner(p) under the break lock, mutagate.mjs:177; n = owner(b), 140
Reread(i) == \E k \in Level :
  /\ At(i, k, "reread")
  /\ n' = [n EXCEPT ![i][k] = Owner(file[k])]
  /\ pc' = [pc EXCEPT ![i][k] = "recheck"]
  /\ UNCHANGED <<file, state, alive, frozen, lvl, o, snap, wrote, froze, broke, deep, watch, kills, sleeps, freezes>>

\* n && n.token === o.token && abandoned(p, n), with a new stat, mutagate.mjs:178; && abandonedBreak(b, n), 140.
\* The token compare counts at a break lock too: its owner was judged dead before this read, so the file cannot
\* change after it. Without the compare, a holder that removes its break lock and is killed later looks like a dead
\* holder of the file that is there now (four processes, two kills).
Recheck(i) == \E k \in Level :
  LET same == n[i][k] # Gone /\ n[i][k] = o[i][k]
      still == Abandoned(k, n[i][k])
  IN /\ At(i, k, "recheck")
     /\ pc' = [pc EXCEPT ![i][k] = IF same /\ still THEN "rm" ELSE "unbreak"]
     /\ UNCHANGED <<file, state, alive, frozen, lvl, o, n, snap, wrote, froze, broke, deep, watch, kills, sleeps, freezes>>

\* fs.rmSync(p), mutagate.mjs:178; fs.rmSync(b), 140: removes the file that is at the path now
Remove(i) == \E k \in Level :
  /\ At(i, k, "rm")
  /\ file' = [file EXCEPT ![k] = Missing]
  /\ broke' = (broke \/ k = 0)
  /\ pc' = [pc EXCEPT ![i][k] = "unbreak"]
  /\ Moved(k)
  /\ UNCHANGED <<state, alive, frozen, lvl, o, n, snap, wrote, froze, deep, kills, sleeps, freezes>>

\* unbreak() and un(): fs.unlinkSync(b), mutagate.mjs:137, with no token check: removes the file that is at the path
\* now. A breaker goes back to create (continue, 180; the loop, 136). A release is done (161).
Unlink(i) == \E k \in Level :
  /\ Runs(i) /\ lvl[i] = k /\ pc[i][k] \in {"unbreak", "runbreak"}
  /\ file' = IF pc[i][k + 1] = "held" THEN [file EXCEPT ![k + 1] = Missing] ELSE file
  /\ pc' = [pc EXCEPT ![i][k] = IF pc[i][k] = "unbreak" THEN "open" ELSE "done", ![i][k + 1] = "idle"]
  /\ o' = [o EXCEPT ![i][k] = Gone]
  /\ n' = [n EXCEPT ![i][k] = Gone]
  /\ UNCHANGED <<state, alive, frozen, lvl, snap, wrote, froze, broke, deep, watch, kills, sleeps, freezes>>

----------------------------------------------------------------------------
\* updateState, mutagate.mjs:188-199: the critical section of the level 0 lock

\* s = state(c), mutagate.mjs:192
ReadState(i) ==
  /\ At(i, 0, "read")
  /\ snap' = [snap EXCEPT ![i] = state]
  /\ pc' = [pc EXCEPT ![i][0] = "put"]
  /\ UNCHANGED <<file, state, alive, frozen, lvl, o, n, wrote, froze, broke, deep, watch, kills, sleeps, freezes>>

\* atomic(c.stateFile, s), mutagate.mjs:196: the rename puts this process's copy in place. Then release() (198)
\* takes the break lock first: breakLock(p), 160.
WriteState(i) ==
  /\ At(i, 0, "put")
  /\ state' = snap[i] \cup {i}
  /\ wrote' = wrote \cup {i}
  /\ pc' = [pc EXCEPT ![i][0] = "rwait", ![i][1] = "open"]
  /\ lvl' = [lvl EXCEPT ![i] = 1]
  /\ UNCHANGED <<file, alive, frozen, o, n, snap, froze, broke, deep, watch, kills, sleeps, freezes>>

\* release under the break lock: owner(p)?.token === token, mutagate.mjs:161
Mine(i) ==
  /\ At(i, 0, "mine")
  /\ pc' = [pc EXCEPT ![i][0] = IF Owner(file[0]) = i THEN "drop" ELSE "runbreak"]
  /\ UNCHANGED <<file, state, alive, frozen, lvl, o, n, snap, wrote, froze, broke, deep, watch, kills, sleeps, freezes>>

\* fs.unlinkSync(p) when the token was its own, mutagate.mjs:161
Drop(i) ==
  /\ At(i, 0, "drop")
  /\ file' = [file EXCEPT ![0] = Missing]
  /\ pc' = [pc EXCEPT ![i][0] = "runbreak"]
  /\ Moved(0)
  /\ UNCHANGED <<state, alive, frozen, lvl, o, n, snap, wrote, froze, broke, deep, kills, sleeps, freezes>>

\* The heartbeat, fs.utimesSync(p), mutagate.mjs:154: touches the file that is at the path now. It fires only when
\* the holder awaits, so never in updateState and never under a break lock (breakLock has no await);
\* a target lock holder (runTarget) does it. The model lets every level 0 holder do it.
Touch(i) ==
  /\ Runs(i) /\ pc[i][0] \in {"read", "put"}
  /\ file[0].pid # 0 /\ file[0].old
  /\ file' = [file EXCEPT ![0].old = FALSE]
  /\ Moved(0)
  /\ UNCHANGED <<state, alive, frozen, lvl, pc, o, n, snap, wrote, froze, broke, deep, kills, sleeps, freezes>>

----------------------------------------------------------------------------
\* What happens to the processes and the clock

\* A signal ends the process at any step; its lock files stay.
Kill(i) ==
  /\ alive[i] /\ pc[i][0] \notin {"done", "busy"} /\ kills < MaxKills
  /\ kills' = kills + 1
  /\ alive' = [alive EXCEPT ![i] = FALSE]
  /\ frozen' = [frozen EXCEPT ![i] = FALSE]
  /\ lvl' = [lvl EXCEPT ![i] = 0]
  /\ pc' = [pc EXCEPT ![i] = [Idle EXCEPT ![0] = "killed"]]
  /\ o' = [o EXCEPT ![i] = None]
  /\ n' = [n EXCEPT ![i] = None]
  /\ snap' = [snap EXCEPT ![i] = {}]
  /\ watch' = [watch EXCEPT ![i] = "stale"]
  /\ UNCHANGED <<file, state, wrote, froze, broke, deep, sleeps, freezes>>

\* The mtime of a file gets over 60 s old: only when no process tends it (no touch, no release).
Age(k) ==
  /\ file[k].pid # 0 /\ ~file[k].old /\ ~Tended(k)
  /\ file' = [file EXCEPT ![k].old = TRUE]
  /\ UNCHANGED <<state, alive, frozen, lvl, pc, o, n, snap, wrote, froze, broke, deep, watch, kills, sleeps, freezes>>

\* The system sleeps for over 60 s: every mtime is old by the wall clock, and every process goes on. The monotonic
\* clock of each process counts the sleep (macOS; Linux does not, which gives a subset of these paths).
Sleep ==
  /\ sleeps < MaxSleeps /\ \E k \in Level : file[k].pid # 0 /\ ~file[k].old
  /\ sleeps' = sleeps + 1
  /\ file' = [k \in Level |-> IF file[k].pid # 0 THEN [file[k] EXCEPT !.old = TRUE] ELSE file[k]]
  /\ watch' = [i \in Proc |-> IF watch[i] = "fresh" THEN "slept" ELSE watch[i]]
  /\ UNCHANGED <<state, alive, frozen, lvl, pc, o, n, snap, wrote, froze, broke, deep, kills, freezes>>

Freeze(i) ==
  /\ Runs(i) /\ pc[i][0] \notin {"done", "busy"} /\ freezes < MaxFreezes
  /\ freezes' = freezes + 1
  /\ frozen' = [frozen EXCEPT ![i] = TRUE]
  /\ froze' = froze \cup {i}
  /\ UNCHANGED <<file, state, alive, lvl, pc, o, n, snap, wrote, broke, deep, watch, kills, sleeps>>

Thaw(i) ==
  /\ alive[i] /\ frozen[i]
  /\ frozen' = [frozen EXCEPT ![i] = FALSE]
  /\ UNCHANGED <<file, state, alive, lvl, pc, o, n, snap, wrote, froze, broke, deep, watch, kills, sleeps, freezes>>

Next ==
  \/ \E i \in Proc : \/ Open(i) \/ Write(i) \/ ReadOwner(i) \/ Stat(i) \/ Reread(i) \/ Recheck(i) \/ Remove(i)
                     \/ Unlink(i) \/ ReadState(i) \/ WriteState(i) \/ Mine(i) \/ Drop(i) \/ Touch(i)
                     \/ Kill(i) \/ Freeze(i) \/ Thaw(i)
  \/ \E k \in Level : Age(k)
  \/ Sleep

Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
\* In updateState between the return of lock and the call of release (mutagate.mjs:191-198)
Holds(i) == alive[i] /\ pc[i][0] \in {"read", "put"}

\* P1. Two processes never hold the same lock at once.
OneHolder == Cardinality({i \in Proc : Holds(i)}) <= 1
\* P2. An update that updateState wrote stays in the session state.
NoLostUpdate == wrote \subseteq state
\* P3. Two processes that were never frozen never hold the same lock at once (ADR-0023: only a holder that
\* does not touch its lock loses it).
HealthyHoldersExclude == Cardinality({i \in Proc : Holds(i) /\ i \notin froze}) <= 1
\* The model has enough break levels for these bounds.
DepthIsEnough == ~deep
\* Goal, must break: no process gets the lock after a breaker removed it (else nothing ever breaks a lock).
GoalNoTakeover == ~(broke /\ \E i \in Proc : Holds(i))
=============================================================================
