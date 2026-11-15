-------------------------------- MODULE Lock --------------------------------
\* The cache lock of mutagate (ADR-0023): lock, abandoned, release and break in scripts/mutagate.mjs,
\* and updateState as the critical section. Line numbers are at the sync commit in SKILL.md.
\* Each process action is one syscall of that code. SKILL.md lists what the model assumes about time.
EXTENDS Integers, FiniteSets

CONSTANTS Procs,       \* processes that call updateState on one session state file at once
          MaxKills,    \* processes that a signal ends at any step (a hook timeout kill)
          MaxSleeps,   \* system sleeps: the wall clock jumps over 60 s, every process continues
          MaxFreezes   \* times that one process stops for over 60 s while the others run (SIGSTOP, a paused VM)

Proc == 1..Procs
Top == 2
Level == 0..Top        \* 0: the lock file p; 1: p.break; 2: p.break.break (lock calls itself, mutagate.mjs:140)
Tokens == 1..12        \* crypto.randomUUID(), mutagate.mjs:124; a token is used again only when nothing refers to it

VARIABLES
  file,     \* file[k]: the lock file of level k; tok 0: no file; written FALSE: created, still empty (128 to 129);
            \* old: its mtime is over 60 s before the wall clock (121)
  state,    \* the session state file, as the set of processes whose update it holds (atomic, 157)
  alive,    \* process.kill(pid, 0) succeeds (118)
  frozen,   \* the process is stopped; it takes no step
  lvl,      \* the level of the deepest lock call that the process is in
  pc,       \* pc[i][k]: where process i is in its lock call of level k
  tok,      \* tok[i][k]: the token of the file that process i created at level k (124, 129)
  o,        \* o[i][k]: owner(p) as the waiter read it (138)
  n,        \* n[i][k]: owner(p) as the breaker read it again (141)
  match,    \* match[i][k]: release read its own token in the file (132)
  snap,     \* the state that updateState read (154)
  wrote,    \* ghost: processes whose state write happened
  froze,    \* ghost: processes that were frozen at some time
  broke,    \* ghost: a breaker removed the level 0 lock file
  deep,     \* ghost: a process had to break the lock of level Top; the model has no level above it
  kills, sleeps, freezes

vars == <<file, state, alive, frozen, lvl, pc, tok, o, n, match, snap, wrote, froze, broke, deep, kills, sleeps, freezes>>

Missing == [pid |-> 0, tok |-> 0, written |-> FALSE, old |-> FALSE]
Nobody == [pid |-> 0, tok |-> 0]
\* owner, mutagate.mjs:120: {} for no file and for a file that does not parse (empty)
Owner(f) == IF f.tok # 0 /\ f.written THEN [pid |-> f.pid, tok |-> f.tok] ELSE Nobody
\* dead, mutagate.mjs:120
Dead(ow) == ow.pid # 0 /\ ~alive[ow.pid]
Runs(i) == i # 0 /\ alive[i] /\ ~frozen[i]
Idle == [k \in Level |-> "idle"]
None == [k \in Level |-> Nobody]
Zero == [k \in Level |-> 0]
Used == {file[k].tok : k \in Level} \cup {tok[i][k] : i \in Proc, k \in Level}
        \cup {o[i][k].tok : i \in Proc, k \in Level} \cup {n[i][k].tok : i \in Proc, k \in Level}
FreshTok == CHOOSE t \in Tokens : t \notin Used

Init ==
  /\ file = [k \in Level |-> Missing]
  /\ state = {}
  /\ alive = [i \in Proc |-> TRUE]
  /\ frozen = [i \in Proc |-> FALSE]
  /\ lvl = [i \in Proc |-> 0]
  /\ pc = [i \in Proc |-> [Idle EXCEPT ![0] = "open"]]
  /\ tok = [i \in Proc |-> Zero]
  /\ o = [i \in Proc |-> None]
  /\ n = [i \in Proc |-> None]
  /\ match = [i \in Proc |-> [k \in Level |-> FALSE]]
  /\ snap = [i \in Proc |-> {}]
  /\ wrote = {}
  /\ froze = {}
  /\ broke = FALSE
  /\ deep = FALSE
  /\ kills = 0 /\ sleeps = 0 /\ freezes = 0

At(i, k, where) == Runs(i) /\ lvl[i] = k /\ pc[i][k] = where

----------------------------------------------------------------------------
\* lock(p, budget), mutagate.mjs:122-148

\* fs.openSync(p, 'wx'), mutagate.mjs:128: creates the file only when there is none, else EEXIST (134)
Open(i) == \E k \in Level :
  /\ At(i, k, "open")
  /\ IF file[k].tok = 0
       THEN /\ file' = [file EXCEPT ![k] = [pid |-> i, tok |-> FreshTok, written |-> FALSE, old |-> FALSE]]
            /\ tok' = [tok EXCEPT ![i][k] = FreshTok]
            /\ pc' = [pc EXCEPT ![i][k] = "write"]
       ELSE /\ pc' = [pc EXCEPT ![i][k] = "owner"]
            /\ UNCHANGED <<file, tok>>
  /\ UNCHANGED <<state, alive, frozen, lvl, o, n, match, snap, wrote, froze, broke, deep, kills, sleeps, freezes>>

\* fs.writeFileSync(fd, {pid, token}), mutagate.mjs:129: writes into the file that this call created, also when
\* another process removed it from the path. Then lock returns the release function (132): the process holds the lock.
Write(i) == \E k \in Level :
  /\ At(i, k, "write")
  /\ file' = IF file[k].tok = tok[i][k] THEN [file EXCEPT ![k].written = TRUE] ELSE file
  /\ IF k = 0
       THEN pc' = [pc EXCEPT ![i][0] = "read"] /\ lvl' = lvl                     \* updateState goes on, mutagate.mjs:152
       ELSE /\ pc' = [pc EXCEPT ![i][k] = "held", ![i][k - 1] = "reread"]        \* unbreak is set, mutagate.mjs:141
            /\ lvl' = [lvl EXCEPT ![i] = k - 1]
  /\ UNCHANGED <<state, alive, frozen, tok, o, n, match, snap, wrote, froze, broke, deep, kills, sleeps, freezes>>

\* o = owner(p), mutagate.mjs:138
ReadOwner(i) == \E k \in Level :
  /\ At(i, k, "owner")
  /\ o' = [o EXCEPT ![i][k] = Owner(file[k])]
  /\ pc' = [pc EXCEPT ![i][k] = "stat"]
  /\ UNCHANGED <<file, state, alive, frozen, lvl, tok, n, match, snap, wrote, froze, broke, deep, kills, sleeps, freezes>>

\* No lock for now, mutagate.mjs:142-145. A call with budget 0 (every level above 0) returns null at once, so the
\* calls end down to level 0; level 0 polls again or its budget ends (updateState throws "session state busy", 151).
NoLock(i) ==
  /\ lvl' = [lvl EXCEPT ![i] = 0]
  /\ \E next \in {"open", "busy"} : pc' = [pc EXCEPT ![i] = [Idle EXCEPT ![0] = next]]
  /\ o' = [o EXCEPT ![i] = None]

\* st = fs.statSync(p) and the decision to break, mutagate.mjs:138-140
Stat(i) == \E k \in Level :
  LET f == file[k]
      abandoned == f.tok # 0 /\ (f.old \/ Dead(o[i][k]))      \* abandoned(p, o, st), mutagate.mjs:121
      \* now - seen.at >= Math.min(15000, budget / 2), mutagate.mjs:139-140. Level 0 (budget 5 s or a run budget):
      \* a process that runs touches or releases its lock inside that window (SKILL.md, assumptions), so the
      \* window ends only for the file of a dead or frozen process. Above level 0 the budget is 0: no window.
      window == IF k = 0 THEN ~Runs(f.pid) ELSE TRUE
  IN /\ At(i, k, "stat")
     /\ IF abandoned /\ (Dead(o[i][k]) \/ window)
          THEN IF k < Top
                 THEN /\ lvl' = [lvl EXCEPT ![i] = k + 1]                        \* await lock(p + '.break', 0)
                      /\ pc' = [pc EXCEPT ![i][k] = "wait", ![i][k + 1] = "open"]
                      /\ UNCHANGED <<o, deep>>
                 ELSE NoLock(i) /\ deep' = TRUE
          ELSE NoLock(i) /\ UNCHANGED deep
     /\ UNCHANGED <<file, state, alive, frozen, tok, n, match, snap, wrote, froze, broke, kills, sleeps, freezes>>

\* n = owner(p) under the break lock, mutagate.mjs:141
Reread(i) == \E k \in Level :
  /\ At(i, k, "reread")
  /\ n' = [n EXCEPT ![i][k] = Owner(file[k])]
  /\ pc' = [pc EXCEPT ![i][k] = "recheck"]
  /\ UNCHANGED <<file, state, alive, frozen, lvl, tok, o, match, snap, wrote, froze, broke, deep, kills, sleeps, freezes>>

\* n.token === o.token && abandoned(p, n), with a new stat, mutagate.mjs:141
Recheck(i) == \E k \in Level :
  LET f == file[k]
      same == n[i][k].tok = o[i][k].tok
      abandoned == f.tok # 0 /\ (f.old \/ Dead(n[i][k]))
  IN /\ At(i, k, "recheck")
     /\ pc' = [pc EXCEPT ![i][k] = IF same /\ abandoned THEN "rm" ELSE "unbreak"]
     /\ UNCHANGED <<file, state, alive, frozen, lvl, tok, o, n, match, snap, wrote, froze, broke, deep, kills, sleeps, freezes>>

\* fs.rmSync(p), mutagate.mjs:141: removes the file that is at the path now
Remove(i) == \E k \in Level :
  /\ At(i, k, "rm")
  /\ file' = [file EXCEPT ![k] = Missing]
  /\ broke' = (broke \/ k = 0)
  /\ pc' = [pc EXCEPT ![i][k] = "unbreak"]
  /\ UNCHANGED <<state, alive, frozen, lvl, tok, o, n, match, snap, wrote, froze, deep, kills, sleeps, freezes>>

\* unbreak(): owner(p.break).token === token, mutagate.mjs:132
Unbreak(i) == \E k \in Level :
  /\ At(i, k, "unbreak")
  /\ match' = [match EXCEPT ![i][k + 1] = (Owner(file[k + 1]).tok = tok[i][k + 1])]
  /\ pc' = [pc EXCEPT ![i][k] = "unlink"]
  /\ UNCHANGED <<file, state, alive, frozen, lvl, tok, o, n, snap, wrote, froze, broke, deep, kills, sleeps, freezes>>

\* fs.unlinkSync(p.break) when the token was its own, mutagate.mjs:132; then continue (141) to openSync
Unlink(i) == \E k \in Level :
  /\ At(i, k, "unlink")
  /\ file' = IF match[i][k + 1] THEN [file EXCEPT ![k + 1] = Missing] ELSE file
  /\ pc' = [pc EXCEPT ![i][k] = "open", ![i][k + 1] = "idle"]
  /\ tok' = [tok EXCEPT ![i][k + 1] = 0]
  /\ o' = [o EXCEPT ![i][k] = Nobody]
  /\ n' = [n EXCEPT ![i][k] = Nobody]
  /\ match' = [match EXCEPT ![i][k + 1] = FALSE]
  /\ UNCHANGED <<state, alive, frozen, lvl, snap, wrote, froze, broke, deep, kills, sleeps, freezes>>

----------------------------------------------------------------------------
\* updateState, mutagate.mjs:149-160: the critical section of the level 0 lock

\* s = state(c), mutagate.mjs:154
ReadState(i) ==
  /\ At(i, 0, "read")
  /\ snap' = [snap EXCEPT ![i] = state]
  /\ pc' = [pc EXCEPT ![i][0] = "put"]
  /\ UNCHANGED <<file, state, alive, frozen, lvl, tok, o, n, match, wrote, froze, broke, deep, kills, sleeps, freezes>>

\* atomic(c.stateFile, s), mutagate.mjs:157: the rename puts this process's copy in place
WriteState(i) ==
  /\ At(i, 0, "put")
  /\ state' = snap[i] \cup {i}
  /\ wrote' = wrote \cup {i}
  /\ pc' = [pc EXCEPT ![i][0] = "release"]
  /\ UNCHANGED <<file, alive, frozen, lvl, tok, o, n, match, snap, froze, broke, deep, kills, sleeps, freezes>>

\* release(): owner(p).token === token, mutagate.mjs:132
Release(i) ==
  /\ At(i, 0, "release")
  /\ match' = [match EXCEPT ![i][0] = (Owner(file[0]).tok = tok[i][0])]
  /\ pc' = [pc EXCEPT ![i][0] = "drop"]
  /\ UNCHANGED <<file, state, alive, frozen, lvl, tok, o, n, snap, wrote, froze, broke, deep, kills, sleeps, freezes>>

\* fs.unlinkSync(p) when the token was its own, mutagate.mjs:132
Drop(i) ==
  /\ At(i, 0, "drop")
  /\ file' = IF match[i][0] THEN [file EXCEPT ![0] = Missing] ELSE file
  /\ pc' = [pc EXCEPT ![i][0] = "done"]
  /\ tok' = [tok EXCEPT ![i][0] = 0]
  /\ match' = [match EXCEPT ![i][0] = FALSE]
  /\ UNCHANGED <<state, alive, frozen, lvl, o, n, snap, wrote, froze, broke, deep, kills, sleeps, freezes>>

\* The heartbeat, fs.utimesSync(p), mutagate.mjs:131: touches the file that is at the path now. It fires only when
\* the holder awaits, so never in updateState and never under a break lock (no await between 141's lock and unbreak);
\* a target lock holder (runTarget) does it. The model lets every level 0 holder do it.
Touch(i) ==
  /\ Runs(i) /\ pc[i][0] \in {"read", "put"}
  /\ file[0].tok # 0 /\ file[0].old
  /\ file' = [file EXCEPT ![0].old = FALSE]
  /\ UNCHANGED <<state, alive, frozen, lvl, pc, tok, o, n, match, snap, wrote, froze, broke, deep, kills, sleeps, freezes>>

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
  /\ tok' = [tok EXCEPT ![i] = Zero]
  /\ o' = [o EXCEPT ![i] = None]
  /\ n' = [n EXCEPT ![i] = None]
  /\ match' = [match EXCEPT ![i] = [k \in Level |-> FALSE]]
  /\ snap' = [snap EXCEPT ![i] = {}]
  /\ UNCHANGED <<file, state, wrote, froze, broke, deep, sleeps, freezes>>

\* The mtime of a file gets over 60 s old: only when the process that made it is dead or frozen (no touch, no release).
Age(k) ==
  /\ file[k].tok # 0 /\ ~file[k].old /\ ~Runs(file[k].pid)
  /\ file' = [file EXCEPT ![k].old = TRUE]
  /\ UNCHANGED <<state, alive, frozen, lvl, pc, tok, o, n, match, snap, wrote, froze, broke, deep, kills, sleeps, freezes>>

\* The system sleeps for over 60 s: every mtime is old by the wall clock, and every process goes on.
Sleep ==
  /\ sleeps < MaxSleeps /\ \E k \in Level : file[k].tok # 0 /\ ~file[k].old
  /\ sleeps' = sleeps + 1
  /\ file' = [k \in Level |-> IF file[k].tok # 0 THEN [file[k] EXCEPT !.old = TRUE] ELSE file[k]]
  /\ UNCHANGED <<state, alive, frozen, lvl, pc, tok, o, n, match, snap, wrote, froze, broke, deep, kills, freezes>>

Freeze(i) ==
  /\ Runs(i) /\ pc[i][0] \notin {"done", "busy"} /\ freezes < MaxFreezes
  /\ freezes' = freezes + 1
  /\ frozen' = [frozen EXCEPT ![i] = TRUE]
  /\ froze' = froze \cup {i}
  /\ UNCHANGED <<file, state, alive, lvl, pc, tok, o, n, match, snap, wrote, broke, deep, kills, sleeps>>

Thaw(i) ==
  /\ alive[i] /\ frozen[i]
  /\ frozen' = [frozen EXCEPT ![i] = FALSE]
  /\ UNCHANGED <<file, state, alive, lvl, pc, tok, o, n, match, snap, wrote, froze, broke, deep, kills, sleeps, freezes>>

Next ==
  \/ \E i \in Proc : \/ Open(i) \/ Write(i) \/ ReadOwner(i) \/ Stat(i) \/ Reread(i) \/ Recheck(i) \/ Remove(i)
                     \/ Unbreak(i) \/ Unlink(i) \/ ReadState(i) \/ WriteState(i) \/ Release(i) \/ Drop(i) \/ Touch(i)
                     \/ Kill(i) \/ Freeze(i) \/ Thaw(i)
  \/ \E k \in Level : Age(k)
  \/ Sleep

Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
\* In updateState between the return of lock and the call of release (mutagate.mjs:152-159)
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
