# mutagate

mutagate runs scoped mutation tests when an agent writes a test and gates task completion on the score. This file is the glossary for its ADRs, docs, messages and code.

## Language

### Targets and results

**Target**:
A production file that a registered test covers, named by its class, module or path. The gate scores one target at a time.
_Avoid_: production target, subject, mutated file, source under test

**Score scope**:
The choice of mutant locations that count in a Target's score: the whole Target, or its lines changed against the Session base commit. It differs from install scope (project or user), the dirty files that a Session base retains, and a Runner's scoped project inputs, which determine what the tool can build and test.
_Avoid_: install scope, input scope, test scope

**Secondary target**:
A target that the test only imports, beside the primary target it names. The gate skips it by default.
_Avoid_: dependency target, imported target, extra target

**Registration**:
The session record that binds a test file to its targets. A PostToolUse on a test, `mutagate run <test>`, or a Stop or `check` that finds a test file changed in the session (ADR-0029) creates it. A file with inline tests (Rust `#[cfg(test)]` or `#[test]`) is its own test and its own target: a write that changes its test code, or `mutagate run` on it, creates its Registration; before that, a write that changes only its production code makes it an Edited file (ADR-0026).
_Avoid_: tracking, scheduling, enrolment

**Repo file list**:
The repo files that detection and target resolution use. In a Git repo, it holds only the files that Git lists.
_Avoid_: file index, scan result

**Result**:
The normalized outcome of one mutation run for a target: status `pass`, `below`, `unscored` or `error`, with score and survivors.
_Avoid_: report, score file, outcome

**Survivor**:
A mutant that no registered test killed. It appears in the report with a waiver id.
_Avoid_: surviving mutant, escaped mutant, live mutant

**Waiver**:
A human-approved entry in `.mutagate/waivers.json` that removes one survivor id from the score, with a reason.
_Avoid_: exemption, suppression, ignore rule

**Fingerprint**:
The digest of a target's registered tests, the config, the scoped project inputs and mutagate's own scoring code. A result is usable only while its fingerprint matches.
_Avoid_: hash, cache key, checksum

**Stale**:
The state of a target whose result's fingerprint no longer matches the repo. A stale target is pending until a new run publishes. A run that saw a write to these files publishes nothing, also when the write restored the bytes.
_Avoid_: outdated, invalidated, dirty

**Edited file**:
A production file the agent wrote in this session. An error that names one is agent-caused; the gate lists edited files that no target mutates.
_Avoid_: touched file, changed file, modified file

**Pending**:
The state of a target for which no usable result exists. A stale target is pending; a result whose registered tests were deleted counts as pending.
_Avoid_: in progress, waiting, unscored (for this state)

**Final unscored**:
A result without a score that does not change without action. Reasons: no mutants to test, every mutant errored, no coverage, run budget exceeded, tests deleted, no tests collected in the scoped copy.
_Avoid_: pending, empty result, null score

**No mutants to test**:
The final unscored reason for a target whose file yields no eligible mutant. It is no obligation and counts as pass, after the one-time block when its total fell from a below Result in the session.
_Avoid_: zero mutants, empty run, nothing to mutate

**Target verdict**:
The classification of one target: pending, retry (an error result with a second attempt left) or the final result status, with its obligation (block, warn or none) and its exit code. The gate, `run --sync`, `status`, the worker and the async hook take it from one function.
_Avoid_: target state, decision

**Target lifecycle**:
The steps of a target from its registration to its delivered report: edit, run, publish or invalidate, target verdict and block. One section of `scripts/mutagate.mjs` owns them, and only its transitions write the session state, apart from the Copilot outbox and `stopStreak` (ADR-0031).
_Avoid_: state machine, state store

### Runs

**Runner**:
The per-language adapter that drives a mutation engine (PIT, Stryker, mutmut, gomutants, Stryker.NET, cargo-mutants) and gives a Runner outcome.
_Avoid_: engine, backend, driver

**Runner outcome**:
What a Runner gives `runTarget`: the mutants in the words of its tool, which `classify` gives a category, a plain text, `public` and a junk rule one time before the result stores them; or, with no score, an error with a kind (unscored, budget, infra) or no kind (the agent-caused check decides).
_Avoid_: runner result, raw result

**Language profile**:
What mutagate knows about one language: the file extensions it owns, its default test globs, its Runner, its file rules and its Target resolution rules. A profile can be opt-in (Rust): the default of `languages` leaves it out, so a project names it. A profile can have the hook `inline`, which finds inline tests in the file text. A file whose extension no profile owns has no language: hooks ignore it, and `run` refuses it with a usage error.
_Avoid_: language adapter, language plugin, language config

**Worker**:
The detached process that runs one target under its lock and publishes the result.
_Avoid_: background job, runner process, daemon

**Abandoned lock**:
A lock whose holder is dead or has not renewed it for 60 s. One waiter takes it over: the lock of a dead holder at once, the lock of a live pid only after that waiter saw no renewal for 15 s of watched time, in which a system sleep counts at most 1 s. So a waiter with a shorter budget (the session state lock, the cache prune) never takes over the lock of a live pid. A target whose lock is abandoned is not in flight (ADR-0023).
_Avoid_: stale lock, expired lock

**Data dir**:
The directory under the cache root that holds the session state, results, logs and scratch copies of one repo path.
_Avoid_: repo cache, state dir

**Cache prune**:
The daily cleanup that SessionStart starts in the background. It deletes old report dirs, the state and results of idle sessions, and the data dirs of repo paths that no longer exist (ADR-0024).
_Avoid_: garbage collection, cache eviction

**Scoped copy** (Python):
The per-run copy of the scoped project inputs that mutmut mutates. It is deleted after the result is normalized.
_Avoid_: scratch copy (for Python), work dir, sandbox

**Scratch copy** (C#):
The persistent copy of the scoped project inputs, one per test project under the mutagate data dir, in which Stryker.NET builds and runs.
_Avoid_: scoped copy (for C#), shadow copy, build cache

**Red baseline**:
A runner's report that the registered tests fail before any mutation.
_Avoid_: failing baseline, initial test run failure, dirty baseline

**Agent-caused**:
An error result whose cause lies in the agent's own work: a failing command names a session test, a test-glob match or an edited file, or the runner reports a red baseline, or no registered test exercises a Python target.
_Avoid_: user error, test error, agent fault

### Gate and budgets

**Hook**:
A harness event that mutagate handles: SessionStart, PreToolUse, PostToolUse, Stop, SubagentStop, TaskCompleted, and for Copilot SubagentStart. A native Copilot event maps to one of these (`agentStop` is Stop). Hooks fail open.
_Avoid_: callback, trigger, plugin event

**Gate**:
The check over every target in the session that decides block or allow and the exit code. Stop, SubagentStop, TaskCompleted, the Copilot `agentStop` of the root agent and `check` run it.
_Avoid_: completion check, verdict, blocker

**Run budget** (`runBudgetSec`):
The longest time one mutation run may take. A run that reaches it is a final unscored result.
_Avoid_: run timeout, execution budget, target budget

**Gate deadline** (`gateBudgetSec`):
The time after the start of the gate past which it makes no new attempt. Hooks always use it; only `check --wait N` raises it, to N when N is larger. A Copilot `agentStop` with timeout T lowers it to T − 2M when that is smaller, M = min(30, ⌊T/4⌋) s, and its watchdog allows at T − M (ADR-0018).
_Avoid_: gate budget, hook budget, check budget

**In-flight wait** (`gateWaitSec`):
The longest time the gate waits for a worker that is already running a target. It never enlarges a budget.
_Avoid_: gate wait, poll timeout, in-flight budget

**Rerun deadline**:
The time, 850 s after the start of an async PostToolUse hook, by which its reruns of stale targets end. It keeps the hook inside its 900 s timeout. The hook starts no target whose last run does not fit before it; such targets stay pending for the gate.
_Avoid_: hook deadline, handler timeout, mutate budget

**Clipped run**:
A run killed at a deadline or budget below the run budget. It is never published; the target stays pending.
_Avoid_: budget kill, partial run, timed-out run

**Usage error**:
A CLI error caused by the command line itself: a bad file, argument or command. It exits 2.
_Avoid_: argument error, CLI error, invalid input

### Sessions and harnesses

**Session**:
The unit of state that groups registrations, results and blocks under one id from the harness. Hook calls and the agent's CLI calls share it.
_Avoid_: conversation, thread, run (for this)

**Session base**:
The `HEAD` commit and the dirty files, with the SHA-1 of each, when a session starts. Test discovery excludes changes made before the session (ADR-0029); diff Score scope compares with the commit and includes work that was uncommitted at the start (ADR-0033).
_Avoid_: snapshot, start state

**Harness**:
The agent CLI that hosts mutagate: Claude Code, Codex CLI, OpenCode, Pi or GitHub Copilot (through a native install).
_Avoid_: agent, host tool, IDE

**Harness profile**:
The rules of one harness for a mutagate call: how its payload maps to the internal shape, how the session and repo are found, and how output and exit code go back. Each call uses exactly one; an inherited hook call has its own.
_Avoid_: harness adapter (an adapter is the OpenCode or Pi translator), harness driver, harness mode

**Inherited hook call**:
A hook call from GitHub Copilot, which also runs the Claude hooks in `.claude/settings.json`. mutagate keeps it inert: no state, no run, no gate (ADR-0015).
_Avoid_: foreign hook, Copilot hook

**Native install**:
mutagate's own Copilot hook file, `.github/hooks/mutagate.json` or the user hook dir. Each command gives `--harness copilot`, so its calls are native hook calls: mutagate normalizes their camelCase payloads and handles them, unlike inherited hook calls (ADR-0020).
_Avoid_: Copilot hook, tagged install

**Spawned handler**:
The detached `hook PostToolUse --mutate --harness copilot` process that a native hook call starts with its raw payload, because Copilot has no async hooks. It puts its reports in the outbox. No hook file installs it, so mutagate never treats its payload as a VS Code Local payload and does not record it.
_Avoid_: async hook, worker (for this)

**Outbox**:
The list in the Copilot session state of reports from spawned handlers that wait for a delivery point: one entry for each target, from its newest run. An entry whose run no longer gives the current result of the target (stale), an entry whose result is now a pass, and an entry that is already the delivered report, leave it without delivery. A report that a gate block, `check` or `run --sync` gives removes only the entry of its run (ADR-0019).
_Avoid_: queue, inbox, pending reports

**Delivery point**:
A Copilot `postToolUse` call of the root agent for a write or shell tool: `create`, `edit`, `str_replace_editor`, `apply_patch`, `bash`, `powershell` or `read_bash`. It sends the fresh outbox entries that are not a pass now and not the delivered report as `additionalContext` (ADR-0019).
_Avoid_: drain hook, flush point

**Delivered report**:
The last report of a target that got to the agent: a hook gave it, a gate blocked with it, or `check` or `run --sync` printed it. mutagate does not give the same report for that target again. A pass clears it, so a later regression goes out again (ADR-0019).
_Avoid_: ledger, reported, shown

**Portable install**:
A project install whose hook commands find the skill through the Git top level and whose adapters find the runtime relative to the adapter file, so the committed config works on each clone (ADR-0013).
_Avoid_: relative install, repo install

**Skill dir**:
The directory that holds `SKILL.md` and `scripts/`, for example `.agents/skills/mutagate`. A portable install needs it in each clone.
_Avoid_: skill folder, package dir, install dir

**Skill package**:
The files a user installs: `SKILL.md`, `README.md`, `LICENSE`, `scripts/` and `references/`. It excludes tests, evals and dev docs.
_Avoid_: bundle, dist, artifact

**Skill branch**:
The generated Git branch `skill` that holds only the skill package for one release; users install from it (ADR-0014).
_Avoid_: release branch, dist branch

**Install stamp**:
The mutagate version and install scope that `install` writes into the hook config or adapter. When it is missing or its version differs from the skill's version, SessionStart and `doctor` give the `install` command to run again (ADR-0017).
_Avoid_: installed version file, install marker

**Machine-local**:
Config that holds absolute paths of one machine. Do not commit it. Install warns when a project install is machine-local.
_Avoid_: absolute install, local config

### Releases

**Stable surface**:
What changes only in a major version from 1.0: the config keys with their defaults and types, the commands, flags and environment variables, the exit codes, the Result format, the waiver file, the files that `install` writes, the entry points and the rule that hooks fail open. `test/surface.test.mjs` pins it (ADR-0028).
_Avoid_: public API, contract, stable API

**Unknown config key**:
A key of the project or user config file that mutagate does not know. mutagate ignores it and applies the rest; `doctor` and `check` name it (ADR-0028).
_Avoid_: invalid key, extra key
