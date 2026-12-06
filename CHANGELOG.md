# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/). From 1.0.0, the stable surface ([ADR-0028](https://github.com/keyboardsamurai/mutagate/blob/main/docs/adr/0028-the-stable-surface-from-1-0.md)) changes only in a major version, and a minor version can add to it; in 0.x, a minor version can still break config or output.

## [Unreleased]

### Added

- Rust, experimental and opt-in: name `rust` in `languages` of `.mutagate/config.json`. cargo-mutants 27.1.0 (installed into the tools cache, needs Rust 1.88+) mutates the target file and runs the tests of its package. `tests/<name>.rs` resolves to `src/<name>.rs`, and a file with inline tests is its own test when a write changes its test code. `doctor` checks the Rust toolchain only when the config names `rust` (ADR-0026).
- `doctor` and `check` name each config key that mutagate does not know, for the project and the user config file: `unknown config key: treshold in <file>`. mutagate ignores the key and applies the rest of the config. Before, it kept the key and said nothing, so a typo had no effect and no message. The exit codes do not change, and hooks say nothing about it (ADR-0028).
- ADR-0028 states the stable surface from 1.0: what changes only in a major version (config keys and defaults, commands, flags and environment variables, exit codes, the result format, the waiver file, the files that `install` writes, the entry points) and what can change in a minor version. The README lists the `schema` key and marks `copilotCloud` and Rust as outside it. The usage line of `check` and `doctor` names `--json`.

### Changed

- A Git checkout has LF line ends on every OS, also with `core.autocrlf=true`, the Windows default (`.gitattributes`). Before, a Windows clone had CRLF line ends, and the tests of the generated runtime, the README and the Kotlin corpus failed there. CI runs `npm test` and `npm run test:installer` on Windows too.
- A file whose extension no language owns now has no language. Before, mutagate took every unknown extension as TypeScript and started Stryker for it. Now hooks ignore such a file (for example, a test glob match `__tests__/data.json` registers nothing), and `mutagate run` on it is a usage error (exit 2) that names the supported languages. These extensions have a language: `.java`, `.kt`, `.py`, `.go`, `.cs`, `.ts`, `.tsx`, `.js`, `.jsx` and `.rs` (opt-in, see Added), and through a test also `.mjs`, `.cjs`, `.mts`, `.cts`, `.vue` and `.svelte`. As before, a test can register these six and resolve to them, and an edit to one of them alone gives no "not mutation-tested" hint (ADR-0025). Existing cached results run again once after the upgrade.
- The candidate list of an unresolved JavaScript or TypeScript test also names its sibling `.mjs`, `.cjs`, `.mts`, `.cts`, `.vue` and `.svelte` files. Before, it left them out, although `--target` accepted them.
- A test file with one of these six extensions resolves by the same naming rule as a `.js` test. For example, `test/FooSpec.mjs` with the test glob `**/*Spec.mjs` now resolves to `lib/Foo.mjs`. Before, it found no target.
- The package has one engine file, `scripts/mutagate-hook.cjs`, and no `scripts/mutagate.mjs` (266.7 KB, from 348.6 KB; the size limit is 300 KB again). `scripts/mutagate` and `scripts/mutagate.cmd` run it, as the hooks do. Cached Results run again one time, because the Fingerprint now hashes the engine file that runs and the new `scripts/outcome.cjs` (ADR-0030).
- `run --sync --json` shows more fields on each mutant in `raw`: `short`, `severity`, `plain` and `public` on each surviving or uncovered mutant, and `rule` (the Kotlin junk rule id) on a filtered mutant. mutagate now classifies each mutant one time, when the tool ran, and the Result file stores this. Before, `raw` had only the fields of the tool output (ADR-0030).
- A tool error whose text names `SIGKILL` or `budget exceeded` is now an ordinary tool error. Before, this text alone counted as a run cut at the Run budget: a Clipped run, which stays pending, or the unscored Result "mutation run exceeded runBudgetSec". Now the signal that ended the tool decides, or a lock wait or a tool install that reached the run deadline (ADR-0030).

### Removed

- The config key `javaRunner`. Nothing read it, and `"standalone"` was its only valid value. A config that sets it now gets the unknown config key report; before, another value made the config invalid, so mutagate used only the defaults.
- The download of `pitest-history-plugin` with the PIT jars: PIT keeps no history (ADR-0032). mutagate does not read or remove old `history/` dirs in the data dir.

### Fixed

- OpenCode: a write with `apply_patch` or `patch` now registers the Targets of the test files in the patch, and the waiver guard now denies such a write to `.mutagate/waivers.json`. OpenCode sends the patch in `patchText`, but mutagate read a patch only from `command` and only for `apply_patch`. A file header now needs no space after the colon, as in OpenCode (`*** Add File:a.py`, or a tab there). Before, a test that a GPT model wrote in OpenCode had no gate (OpenCode 1.18.30 gives GPT models `apply_patch` in place of `write` and `edit`), and the agent could write the waiver file (#81).
- Windows: a write of the session state or of a Result no longer fails when another process holds the file open at that instant (a hook that reads it, a virus scanner). Windows refuses the rename then (`EPERM`). Before, the hook failed open with no message, and the registration of a test could be lost. Now mutagate tries the rename again for about 0.5 s.
- `check` now prints each config error before its report, for example `mutagate: invalid config: <file>` or `mutagate: invalid threshold`. Its exit code does not change. Before, only the SessionStart banner and `doctor` named them, so `check` could report an unknown key of one file and say nothing about a second file that made the whole config fall back to the defaults.
- A config file whose JSON is not an object, for example `[1,2]`, `"abc"`, `5`, `true` or `null`, is now an invalid config, as a file that does not parse (`invalid config: <file>`): mutagate warns once per session and uses only the defaults. Before, mutagate ignored such a file with no message.
- A source file with a long run of blank lines no longer makes a hook slow. The scans for the package clause (Java, Kotlin, Go), for imports and for Go test functions took quadratic time on blank lines: 120 KB of them cost a test edit about 7 s. Now they take about 1 ms. In a mutation run, the Kotlin junk filter (package clause) and the C# test filter (namespace) had the same problem; now they take about 3 ms. The import scan also took quadratic time on Python lines `from x import (` with no `)` after them: 120 KB cost about 0.4 s, 900 KB more than 15 s. Now 120 KB takes about 3 ms.
- Two processes could hold one cache lock at once, and one write of the session state was lost: a test registration was gone, and the gate did not see the target. It needed a system sleep or a process stop of over 60 s inside a window of a few syscalls. Now a lock file holds its pid and token from the first instant (a hard link), only the holder of `<lock>.break` removes a lock file, at a takeover and at a release, and a `.break` file goes only when its pid is dead, or, when it has no pid (an empty file, only with no hard links), when it is over 60 s old (ADR-0023). On a filesystem with no hard links, a smaller window stays.
- After a system sleep, a process that waited for a cache lock could remove the lock of a process that ran, before its late heartbeat, so two processes held one lock. On macOS this happened at the first poll after the wake, whatever the budget; on Linux only with a short budget (the cache prune, a lock wait near the run deadline). Now a waiter removes the lock of a live process only after 15 s with no heartbeat, in which a sleep counts at most 1 s, whatever its budget; with less budget it gets no lock, and after the end of its budget it removes no lock (ADR-0023).
- The survivor flag that marks lines changed against `HEAD` (`in_diff`) now also works when Git config sets `diff.external` (for example difftastic), `color.ui=always` or a textconv driver. Before, such a config hid every changed line. With `diff.interHunkContext` set, it no longer marks the unchanged lines between two changes. This holds for every language.
- Pi: a survivor report from the async PostToolUse hook that arrives while the agent is idle now starts a turn. Before, Pi only added it to the session. When the run took longer than the gate deadline and the in-flight wait, the agent did not see the survivors, and the session ended on the weak test (#34). As in Claude Code, only a score below the threshold or an error that the agent caused starts a turn. A report that arrives while the Stop gate runs starts no turn; when the gate blocks, its block gives the same survivors. A gate block that comes while a turn runs waits for the end of that turn, as Pi refuses a new prompt during a turn.
- Rust: a file with inline tests outside `src/` and `mainRoots` that chose another Target (`--target` or a stored choice) is now also its own Target when no hooked write registered it before. Before, only the chosen Target ran, so `run --sync`, `check` and the Stop gate passed with weak tests in the file (ADR-0026).
- `mutagate uninstall` no longer creates a hook config file. Before, `--agent claude` and `--agent codex` wrote `.claude/settings.json` or `.codex/hooks.json` (in the home dir with `--scope user`) when the file did not exist.
- OpenCode: a survivor report from the async PostToolUse hook that arrives while the agent is idle now starts a reply. Before, the plugin sent it with `noReply`, so OpenCode only added it to the session. When the run took longer than the gate deadline and the in-flight wait, the agent did not see the survivors until the next prompt (#71). As in Claude Code and Pi, only a score below the threshold or an error that the agent caused starts a reply. A report that arrives while the Stop gate of its session waits for the same result starts no reply, because the gate block gives the same survivors. A report that arrives during a turn goes into that turn, as before.
- A TypeScript or JavaScript test no longer gets files such as `.json`, `.html`, `.scss` or `.md` as target candidates. For example, an Angular component spec next to its `.html` template now resolves to the component. Before, the target was ambiguous.
- `install` and `uninstall` with an unknown `--agent` or `--scope` value exit 2, as a usage error. Before, they exited 3, the code of an infrastructure error (ADR-0028).
- Python with mutmut 3: a `conftest.py` in the project root, or in a directory above the tests outside `tests/`, now applies in the mutation run. mutmut 3 runs the tests in its own `mutants/` copy, and mutagate put only the package of the target there. So the fixtures of a root `conftest.py` were missing, every Target gave the error "tests pass in the repo but fail in the scoped copy", and the gate let a weak test pass with a warning. A `pytest.ini` or `tox.ini` in the root did not get into the copy either: pytest used the file of the outer copy, and with `pythonpath` or a root `conftest.py` the tests imported the code that was not mutated, so the Target stayed unscored. A test outside `tests/` and `test/` (for example `checks/test_x.py`) and a subpackage of the target package (an error `FileNotFoundError: mutants/...`) failed in the same way. Now mutmut 3 gets all project files in `mutants/`, and the directories that `mainRoots` adds too, so the action "set mainRoots" in that error now works with mutmut 3 (#84). The sibling modules of a namespace package (a package with no `__init__.py`) are in the copy too, so a module that imports one no longer errors.
- Copilot drops a queued error when a retry publishes a pass while delivery waits for the state lock. A late handler that can read the current Result preserves a newer report when the runs differ in generation or start time.
- The Fingerprint includes local Go replacements in `go.mod` and `go.work`, workspace modules, Cargo path dependencies, and linked TypeScript packages in the repo. Go selection handles compact and empty directive blocks and quoted paths with escapes. The Fingerprint includes relative tsconfig bases. It includes a linked `build.gradle`, `build.gradle.kts`, `pom.xml`, `pyproject.toml`, `setup.cfg`, `package.json`, `go.mod`, `go.work`, `tsconfig*.json` or, for Rust, `Cargo.toml` when the link resolves to a file inside the repo; a linked `.csproj` or `.fsproj` stays out. The selector checks manifest paths before reading them and ignores manifests linked outside the repo. It includes unused Cargo workspace dependency paths and competing root Jest, Vitest and Vite configs. Editing any of them can cause an extra run. Go comments no longer select modules, and blank lines in a workspace file no longer slow Stop disproportionately. Cached Results run again once after the update.
- Stop shows a claimed block even if the state lock is busy when it records the delivered report. Before, it could consume a block round and show only a warning.
- A test that asserts through a helper no longer passes on the kills of an earlier run. PIT and Stryker kept a history for each Target, and it did not see a change of a helper. The gomutants cache did not see a change in another package. Before, when the helper became a no-op, the next run used the old kills: pass, score 1.00. Now each run tests all mutants: below, score 0.00. A run after a test edit takes longer, 0.2 to 0.4 s on the Gradle fixtures. Cached Results run again one time, because the Fingerprint hashes `scripts/runners.cjs` (ADR-0032).
- Java and Kotlin compile reuse now checks the bytes of project JARs and files in classpath directories, including linked files. Project JARs reached through a directory alias or a letter-case variant of the repo path count by their bytes. A cache hit preserves the stamp from compilation. A concurrent build can still change the classes that PIT tests after validation. An incomplete read or a directory link makes the Worker invoke the build tool again. External JARs still count by path, size and mtime. Maven can still accept stale classes when source timestamps are restored (ADR-0032).

### Known limitations

- Stop checks each Target once. A change to an earlier passing Target during the run of a later one can go undetected until the next Stop.

## [0.9.5] - 2026-11-15

The first version after 0.9.2 with a GitHub Release. It has the changes of [0.9.3 and 0.9.4](https://github.com/keyboardsamurai/mutagate/blob/main/CHANGELOG.md); the code of the package is the code of 0.9.4.

### Fixed

- Release: the install check of the publish job no longer has a package size limit of its own (300 KB). The limit is 350 KB, in `test/package.mjs` only. The 0.9.4 package (301,809 bytes) failed that check after its skill tag was pushed.

## [0.9.4] - 2026-11-15

Published as `skill-v0.9.4`, with no GitHub Release and no attestation: the install check of the publish job failed on a stale package size limit (fixed in 0.9.5).

### Fixed

- A hook call that finds the session state locked by another mutagate process now tries again after 1 ms, then 2, 4, 8 and 16 ms, then every 25 ms. Before, it always waited 25 ms, although the lock is held for about 1 ms. Hook calls that run at the same time (parallel tool calls, a test edit next to its background handler) lost 25 ms each; on a 4-core Linux machine the p95 of a Copilot test edit went from 52 ms to 25 ms.

## [0.9.3] - 2026-11-15

Tagged, not published: the release check failed on the hook latency budget (fixed in 0.9.4). 0.9.4 has these changes too.

### Changed

- The one-time pending block and the one-time block for an agent-caused error no longer use a round of `maxRounds`. A score below the threshold still blocks up to `maxRounds` times per target, so the gate can block one target up to `maxRounds` + 2 times in all; with `maxRounds: 0` these two blocks still happen once each. Before, at the default `maxRounds` 2, a pending block and a failing-tests block used both rounds, and a score below the threshold then let the agent finish with a warning.

### Fixed

- A run publishes no result when an input file of its target (a file of the fingerprint) was written during the run, also when the write restored the bytes (an edit and its undo). The target stays pending and runs again. Before, such a run could publish the result of the other file contents as current, and the gate could let the agent stop on a weak test with no message. Existing cached results run again once after the upgrade.
- Go with gremlins: a run on file contents that it ran before no longer counts every mutant as killed. gremlins gives each mutant the time of its coverage run times a coefficient; a coverage run from the Go test cache was so short that every mutant timed out, and a mutant that times out counts as killed, so a weak test passed. mutagate now runs gremlins with `-count=1` in `GOFLAGS` and `--timeout-coefficient=10`. gomutants was not affected.
- C#: a run with a .NET SDK outside the default location (Homebrew) no longer fails with `dotnet-stryker failed (131): .NET location: Not found`. When `DOTNET_ROOT` is not set, mutagate takes it from `dotnet --list-runtimes`.
- `run`, `check`, `status` and `waive` in the Copilot root agent shell now count as Copilot calls (the `harness` field of `trace.jsonl` rows), so the pending message of `run --sync` and `check` asks the agent to set bash `initial_wait` above `check --wait N`, as the `agentStop` gate does. Before, they counted as Claude calls (through the `CLAUDE_*` env of that shell) or as calls of an unknown harness.
- A below or error report that `run --sync` printed is now the delivered report in every harness, as with `check`. Before, only in Copilot with a report in the outbox, so the Claude Code async hook woke the agent again with the same report.
- A pass that a waiver gives (no new run) now clears the delivered report when `check`, `run --sync` or a gate sees it, so the same regression is delivered again after the waiver is removed.
- Copilot: an outbox entry whose run a waiver has since turned into a pass is no longer sent at the next delivery point. A report that `check` or `run --sync` prints, or that an `agentStop` blocks with, removes only the outbox entry of the run it shows, so the entry of a newer run stays.

## [0.9.2] - 2026-11-10

### Added

- GitHub Copilot CLI is a supported harness ([docs/copilot.md](https://github.com/keyboardsamurai/mutagate/blob/main/docs/copilot.md), #35). Its own hooks pass `--harness copilot`, and mutagate maps the Copilot payloads (`create`, `edit`, `apply_patch`, `bash`) to its own. A test edit starts a background run in a detached process, because Copilot has no async hooks; the report reaches the agent as `additionalContext` with its next edit or shell call (`read_bash` too). `agentStop` is the gate, inside its 600 s hook timeout: it works for up to `gateBudgetSec`, starts a worker for a target still pending, asks the agent to set bash `initial_wait` above `check --wait N`, allows after 8 blocks in a row (the Copilot limit), and at 570 s allows and stops its runs. Messages of an allow are progress lines that the model does not see. Subagent edits join the root session (through `parentAgentId`) and are gated at the root `agentStop`. The Copilot cloud coding agent is inert unless the new config key `copilotCloud` is `true` (experimental). In a Copilot sandbox mutagate says `mutagate inactive: cannot write <path>` and does nothing else. The live eval passes for all six languages (README matrix), and VS Code is not claimed.
- `install --agent copilot` installs the GitHub Copilot hooks in their own file: `.github/hooks/mutagate.json`, or with `--scope user` `$COPILOT_HOME/hooks/mutagate.json` (else `~/.copilot/hooks/mutagate.json`). Every hook command exits 0, also without the skill dir, Git or Node. `install` refuses a second scope and names the existing file; `uninstall --agent copilot` deletes the file when only mutagate entries are left.
- `install --agent auto` selects Copilot when the shell has `COPILOT_CLI` or `COPILOT_AGENT_SESSION_ID`, or the repo has `.github/hooks/` or `.github/copilot/` (with `--scope user`, also `COPILOT_HOME` or `~/.copilot`). A `.claude/` dir that holds only `skills/` no longer selects Claude when one of these is present. The `no harness detected` list names `copilot`.
- `doctor` checks the Copilot install when a Copilot hook file or signal is present. It warns when Copilot runs more than one mutagate hook file (both scopes, or another file in a hooks dir), when a Claude project install has no Copilot hook file, and when the skill copy that Copilot loads (`.github/skills`, else `.agents/skills`, else `.claude/skills`) has another `VERSION` than the copy that its hooks run. It fails when the cache root is not writable, and gives the folder trust and managed hooks hints. It also warns when `copilot --version` is not the tested Copilot CLI 1.0.107.
- Live eval: `npm run eval -- --harness copilot` drives Copilot CLI 1.0.107 with `claude-sonnet-5`, the host `copilot` login or `COPILOT_GITHUB_TOKEN` from `.env`, and a fresh `COPILOT_HOME` per run. `npm run test:driver` also runs the Copilot hook file (not on Windows), and `test:drift` skips missing Copilot recordings.

### Changed

- CLI commands in a Copilot CLI shell join its session through `COPILOT_AGENT_SESSION_ID`, after `CLAUDE_CODE_SESSION_ID` and `CODEX_THREAD_ID`. `waive --apply` is refused when `COPILOT_CLI` is set, as in other agent sessions. In the Copilot root agent shell, `run`, `check`, `status` and `waive` use the Git top level as the repo (its data dir and `.mutagate/config.json`), not the shell's directory; `run` reads a relative test path against the shell's directory, else against the Git top level.
- The Copilot cloud coding agent also runs the Claude hooks of `.claude/settings.json`. These inherited calls no longer give the SessionStart notice `mutagate inactive under Copilot` in a cloud job, unless the config has `copilotCloud: true`.
- Without a Copilot hook file, the SessionStart notice under Copilot is now ``mutagate inactive under Copilot: this repo has only the Claude Code install; run `<skill>/scripts/mutagate install --agent copilot`.`` It named mutagate 0.9.2 before.
- Hook rows in `trace.jsonl` (`MUTAGATE_TRACE=1`) have an `exit` field with the hook exit code; rows of Copilot subagent calls also have `agent`. A Copilot gate stopped by its watchdog has the decision `deadline`.
- `run --sync` prints a pending target with the gate's message, `mutagate: <target> results pending; run <skill>/scripts/mutagate check --wait <gateBudgetSec>` (with `--json`: `{"target": …, "status": "pending", "message": …}`), not as an unscored result with "results pending after source changes". The exit code stays 1.
- Tool updates: PIT 1.21.0 → 1.30.2, the Arcmutate Kotlin plugin 1.4.0 → 1.5.2 and gomutants 0.6.1 → 0.7.2; the tested StrykerJS is 9.6.1 (was 9.1.1) with Vitest 4.1.12 (was 3.2.4), and the tested pytest is 9.2.0 (was 8.4.2) with mutmut 2.5.1 and 3.8.1. Kotlin Tier A (Arcmutate licence) is not tested with plugin 1.5.2, and of the live agent evals only the Copilot CLI ones ran with these updates.
- Since PIT 1.23, incremental history is a plugin: mutagate now downloads `org.pitest:pitest-history-plugin` 0.0.1 (SHA-256 pinned) with the PIT jars, so PIT keeps its history between runs. Proxy or offline setups: run `node <skill>/scripts/cache-jars.mjs` again after the update; until then, with `MUTAGATE_OFFLINE=1`, Java and Kotlin runs fail with `offline: missing pitest-command-line`. PIT `EQUIVALENT` mutants are now ignored like Stryker `Ignored` ones: they are not scored and not counted as errors.
- gomutants moved to `github.com/gomutants/gomutants`; mutagate installs 0.7.2 on first use unless a `gomutants` is on PATH, which it uses whatever its version: replace an older one with `go install github.com/gomutants/gomutants@v0.7.2`. It builds with Go 1.26.10 or later; an earlier Go downloads that version (`GOTOOLCHAIN=auto`, the default). gomutants 0.7 keeps a variable or import in use when a mutant removes its last use, so these mutants now run instead of failing to compile, and you can see new survivors of this kind (on the Go eval task 15 more mutants are killed and no score drops).
- Test fixtures and eval tasks: the dependency updates above, plus an npm `overrides` pin of `qs` 6.16.1 (typed-rest-client 2.3.1 pins 6.15.1), clear the reported advisories in the lockfiles (@babel/core, ajv, zod, vitest, @vitest/mocker, tinypool, qs, pytest CVE-2025-71176). minimatch 10.2.6 and deepmerge 4.3.1 (Jest 29) have no upstream fix and stay.

## [0.9.1] - 2026-11-08

### Added

- After the skill is updated and `install` is not run again, SessionStart says `Hooks are from mutagate X, skill is Y: rerun mutagate install --agent <harness>`, with `--scope user` for a user install, and `doctor` warns for each such project or user install (`WARN <harness> <scope> install`). `install` now writes its version and scope into the SessionStart hook command, and the OpenCode and Pi adapters send them in their payload; hooks from earlier versions have none, so run `install` again once after this upgrade (ADR-0017).

### Changed

- The runners moved from `mutagate.mjs` to the lazily loaded `scripts/runners.cjs`, which is hashed into fingerprints.
- The tested mutmut 3 version is now 3.8.1; mutmut 3.8.0 crashes collecting stats with pytest 9.2.
- In a Git repo, detection and target resolution use the files Git lists (`git ls-files -co --exclude-standard`) instead of a repo walk, so a file that Git ignores no longer counts for detection and is no longer a target, and files in submodules or nested repositories are no longer targets (ADR-0016). Fingerprints and Python and .NET copies still include ignored files.

### Fixed

- `doctor` no longer fails `project adapter installed` when the harness has only a user install: the check is now `adapter installed` and counts project and user installs.
- Mutation tool process trees (PIT, Stryker, mutmut, Stryker.NET, Go tools, Maven/Gradle builds) no longer outlive mutagate: it kills them when it exits, and after SIGINT, SIGTERM or SIGHUP (Ctrl-C on `run --sync`, a harness killing a hook at its timeout) it kills them and exits with 128+signal number.
- A lock whose pid was reused by an unrelated process (after a reboot or crash) no longer keeps a target in flight: lock holders renew their lock every 10 s, and a lock whose holder is dead or has not renewed it for 60 s is abandoned. Only one waiter takes over an abandoned lock, and a process deletes only a lock it still holds.
- The async PostToolUse hook (`--mutate`) no longer runs past its 900 s timeout, where the harness killed it mid-run and lost the results: it ends within 850 s, starts a stale target only when its last run fits in the time left, and leaves skipped or cut targets pending for the gate.
- A run cut at the gate deadline or the rerun deadline is no longer reported as exceeding `runBudgetSec` when it started with the full run budget (after a wait for the target lock or a rerun after edits).
- A run killed at its deadline is no longer published as an `error` result when the tool closes with an exit code instead of a signal (on Windows, or when the tool exited but a child process kept its output open).
- An invalid `.mutagate/waivers.json` no longer turns the gate off: it adds no waivers and the report warns about it. Corrupt cached JSON (a torn write after a crash) no longer does either: a corrupt result or classpath file counts as missing and reruns, and a corrupt session state file starts blank with a note on stderr. An unexpected error in one target skips only that target, with a warning, and `check` exits 3, as for an error result.
- `status --json` and `run --sync --json` no longer report a gremlins result as `gomutants` after it is loaded back from the cache.
- A directory that mutagate cannot read (such as a Docker volume owned by another user) no longer disables mutagate for the whole repo: detection, test registration and fingerprints skip it, and `run` no longer exits 3. A file that mutagate cannot read no longer does this either: it counts as empty, and Python and .NET runs do not copy it. Repo scans also skip virtual environments of any name (a subdirectory with `pyvenv.cfg`), `htmlcov/`, `test-results/`, and `.coverage` data, `.DS_Store`, `Thumbs.db` and editor swap and backup files, so these no longer make results stale or get copied for Python runs.
- Concurrent runs of different Java or Kotlin targets in one repo (gate, async hook, workers) no longer compile at the same time and write the same `target/` or `build/` outputs: the Maven or Gradle compile step holds one lock per repo.
- An absolute path through a symlinked alias of the repo (macOS `/tmp` → `/private/tmp`, a symlinked projects dir) is no longer treated as outside the repo, so a test written through it is registered.
- TypeScript runs no longer end as `error` results ("No tests were executed") when the path of the cache root (`CLAUDE_PLUGIN_DATA`, `XDG_CACHE_HOME` or `~/.cache`) contains a symlink, such as a symlinked home dir or the macOS temp dir: mutagate uses the real path of the cache root, so Jest and Vitest get real paths for the Stryker sandbox and config.
- A deleted hook cwd (the agent ran `cd build/x`, then a clean) no longer makes every hook fail, Stop included, for the rest of the session: the hook uses `CLAUDE_PROJECT_DIR`, else its own working directory.
- mutmut 2 runs no longer fail when the `VIRTUAL_ENV` path contains a space.
- A backward clock jump no longer stretches the async hook's 6 s quiet wait or a worker's 3 s start delay.
- Hooks on large repos are faster: test edits and SessionStart no longer compile each glob again for every repo file (target resolution on a 15,000-file repo took 300 ms), a finished run no longer hashes the project inputs while it holds the session state lock (other hooks waited up to 5 s, then dropped their update with "session state busy"), and a result loaded again in one process is not normalized again (per-mutant source reads and a `git diff`). `npm run test:performance` also measures a 15,000-file Git repo.
- The cache no longer grows without limit (it reached 3.5 GB in weeks on an eval machine): once a day SessionStart starts a background prune that deletes report dirs older than 24 h (left by killed runs or `MUTAGATE_DEBUG=1`), session state and results unused for 14 days, and the data dir of a repo path that no longer exists, including its .NET scratch copies. A data dir from before this version, which does not record its repo path, is deleted after 14 days unused. A data dir with a held lock is skipped. A `trace.jsonl` over 10 MB moves to `trace.jsonl.1`. `jars/`, `tools/` and `recorded/` stay.
- A failed background spawn (worker or cache prune) no longer crashes the hook, and on Windows these spawns no longer open a console window.
- Hooks installed with absolute paths (user scope, a skill outside the Git top level, no Git) no longer fail with exit 127 after a Node upgrade (nvm, Homebrew) removes the Node that ran `install`: on macOS and Linux the command runs the skill's `scripts/hook`, which picks Node from `MUTAGATE_NODE`, `scripts/.node-path`, then PATH. Run `install` again to get the new command.
- GitHub Copilot, which also runs the hooks in `.claude/settings.json`, no longer denies every file edit when a clone has no skill dir, `git` or Node: on macOS and Linux the Claude SessionStart, PreToolUse and sync PostToolUse commands end in `|| true` and exit 0 in these cases, and `scripts/hook` exits 0 when it finds no Node (before: exit 127). The Stop, SubagentStop, TaskCompleted and `--mutate` commands and the Codex commands do not change. Run `install --agent claude` again to get the new commands.
- GitHub Copilot CLI no longer runs mutagate through the Claude hooks in `.claude/settings.json`, where each edit waited for mutation runs and Stop spent gate rounds without a block: these inherited calls are inert (exit 0, no state, runs or gate; trace decision `inherited`), and while no Copilot hook file exists (`.github/hooks/mutagate.json`, `~/.copilot/hooks/mutagate.json`) each session starts with `mutagate inactive under Copilot`. The skill update is sufficient; Copilot support comes in 0.9.2 (ADR-0015).

## [0.9.0] - 2026-10-06

First public release (beta).

### Added

- Scoped mutation runs when an agent writes a test: PostToolUse registers the test's targets and a detached worker runs the runner in the background.
- Gate at Stop, SubagentStop and TaskCompleted, and in `mutagate check`: blocks while a target scores below `threshold` (default 0.8), for up to `maxRounds` (default 2); `mode: "advise"` never blocks.
- Runners: PIT 1.21.0 for Java and Kotlin (SHA-256-pinned jars, Kotlin Tier B junk filter, optional licensed Arcmutate Tier A), mutmut 2.5.1 / 3.8.0 for Python (pip or uv), Stryker 9.1.1 for TypeScript/JavaScript (Jest, Vitest), gomutants 0.6.1 with gremlins 0.6.0 fallback for Go, Stryker.NET 5.0.0 for C# (xUnit).
- Harnesses: Claude Code and Codex CLI (native hooks), OpenCode (plugin) and Pi (extension).
- Commands: `run`, `check`, `status`, `detect`, `doctor`, `waive`, `install`, `uninstall`, `--version` / `version`.
- Fingerprints that make results stale after test, production, config or build-input edits.
- Agent-caused errors (red or non-compiling tests, red baseline) block once; infrastructure errors fail open; error results retry once.
- Waivers: agents propose, humans approve.
- Portable project installs: hooks run through a Git-top-level command, so a committed skill dir works in each clone (ADR-0013).
- Install from the generated `skill` branch with `npx skills add keyboardsamurai/mutagate#skill -a <harness> --copy` (ADR-0014); each release attaches the package tarball, `SHA256SUMS` and a build provenance attestation.
- `doctor` prints the version first, hides the tested-versions JSON unless `--json`, and ends a full pass with the restart instruction.
- `install --agent auto` without a detected harness prints the install command per harness and exits 2.
- Live eval suite (`npm run eval`): every harness × language pair passed the `natural` and `forced` scenarios; records in `test/evidence/live/`.
- `SECURITY.md`, `THIRD_PARTY.md`, `CONTRIBUTING.md`, issue templates.

### Known limitations

- Windows is experimental.
- Tool binaries from `go install` and NuGet are not hash-pinned by mutagate.
- Five matrix cells passed one of two runs (see the README).

[Unreleased]: https://github.com/keyboardsamurai/mutagate/compare/v0.9.5...HEAD
[0.9.5]: https://github.com/keyboardsamurai/mutagate/compare/v0.9.4...v0.9.5
[0.9.4]: https://github.com/keyboardsamurai/mutagate/compare/v0.9.3...v0.9.4
[0.9.3]: https://github.com/keyboardsamurai/mutagate/compare/v0.9.2...v0.9.3
[0.9.2]: https://github.com/keyboardsamurai/mutagate/compare/v0.9.1...v0.9.2
[0.9.1]: https://github.com/keyboardsamurai/mutagate/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/keyboardsamurai/mutagate/releases/tag/v0.9.0
