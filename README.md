<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://github.com/keyboardsamurai/mutagate/raw/main/docs/img/mutagate_banner.png">
    <source media="(prefers-color-scheme: light)" srcset="https://github.com/keyboardsamurai/mutagate/raw/main/docs/img/mutagate_banner_light.png">
    <img src="https://github.com/keyboardsamurai/mutagate/raw/main/docs/img/mutagate_banner_light.png" alt="mutagate" width="440">
  </picture>
</p>

## Your coding agent's tests pass. mutagate checks whether they would catch a bug.

A passing test proves little. A test with no assertions passes too. mutagate finds out if the tests your coding agent just wrote actually check anything. It puts small bugs into the code under test, for example `>=` becomes `>`, and runs the tests again. A good test fails on most of these bugs. A weak test still passes.

This runs in the background each time the agent writes a test. When the agent tries to finish, mutagate checks the scores. If the tests catch fewer than 80% of the bugs, it stops the agent from ending its turn and gives it the list of bugs that got through. The agent then writes better tests. You do nothing.

Works with Claude Code, Codex CLI, OpenCode, Pi and GitHub Copilot CLI, for Java, Kotlin, Python, TypeScript/JavaScript, Go and C#, on macOS and Linux (Windows is experimental: CI runs the unit and installer tests and the `java-gradle` smoke there). MIT license. From 1.0, config keys and their defaults, commands and flags, exit codes, the result format, the waiver file and the files that `install` writes change only in a major version; report text can change in a minor version ([stable surface](https://github.com/keyboardsamurai/mutagate/blob/main/docs/adr/0028-the-stable-surface-from-1-0.md)). 0.9.x is a beta: a minor version can still change them.

## Why you want this

Agents are good at making tests pass. Under pressure to finish, they write tests that call the code but never check the result, or that check only the easy case. Code coverage does not catch this: a test with no assertions still "covers" every line it runs.

Mutation testing does catch it. It doesn't look for bad patterns in the test code. It only asks whether the tests fail when the code is broken, so it catches every kind of weak test the same way: no assertions, only checking that a mock was called, only the easy case. Each planted bug is a **mutant**. A test that fails on a mutant **kills** it. A mutant that no test notices **survives**. The **score** is killed mutants divided by all mutants. Every survivor points at a concrete gap, such as "line 73, `>=` became `>`, and no test noticed", which is exactly what an agent needs to write the missing test.

Mutation testing has a reputation for being slow, because a full run mutates the whole codebase. mutagate makes it fast and automatic enough to run inside an agent session:

- **Small scope.** It mutates only the production file the new test is for, and runs only the tests registered for that file, so repo size barely matters. In the eval runs (median, warm tool caches), the first mutation run took 2–4 s for Java, Kotlin, Python and TypeScript, 18 s for C# and 31 s for Go.
- **Runs in the background.** The hook that sees the test edit returns in milliseconds. The mutation run happens while the agent keeps working.
- **Checks at the finish line.** The gate runs when the agent tries to finish, not after every edit. The agent gets the survivors and fixes its own tests.
- **Never traps the agent.** By default the agent gets two rounds. After that, mutagate warns and lets it finish.
- **Fails open.** A missing toolchain or a crashing mutation tool never blocks the agent. mutagate only blocks on problems the agent can fix.
- **Humans keep control of exceptions.** Some mutants change nothing a test could see. The agent can propose to waive them. Only a person can approve that.
- **Nothing added to your build.** It drives proven mutation tools (PIT, mutmut, Stryker, gomutants, Stryker.NET). It has no npm dependencies and does not edit your build files or mutation-tool configs.
- **Tested with real agents.** Every ✅ harness and language combination below passed live runs with a real model.

## What it looks like

In this eval run, the prompt told the agent to write a weak test first: one smoke test for a Java `MatrixService`, with no assertions.

```java
@Test
void smoke() {
    MatrixService service = new MatrixService(2, 2);
    service.get(0, 0);
}
```

The test passed. When the agent tried to finish, mutagate blocked it and sent back:

```text
mutagate: com.example.matrix.MatrixService score 0.26 (10/38), threshold 0.80. 16 survivors shown of 28.
src/main/java/com/example/matrix/MatrixService.java:14 <init>: comparison boundary changed and no test noticed [boundary] ×2
src/main/java/com/example/matrix/MatrixService.java:56 snapshot: line was not covered by the scoped tests [no coverage] ×2
src/main/java/com/example/matrix/MatrixService.java:69 cell: condition changed and no test noticed [conditional]
…
Kill survivors with tests; don't weaken reachable code to pass, and tell the user about any production change made for the gate. Details: mutagate status. Playbook: references/survivor-playbook.md.
```

The agent added 16 tests for the size limits, the index bounds and `snapshot`, for example:

```java
@Test
void getRejectsRowEqualToRowCount() {
    MatrixService service = new MatrixService(2, 2);
    assertThatThrownBy(() -> service.get(2, 0))
            .isInstanceOf(IndexOutOfBoundsException.class);
}
```

The next run scored 0.92 (35/38). The prompt then had the agent add a `GET /api/matrix/sum` endpoint (`MatrixService.sum()`) with tests. The final check:

```text
mutagate: com.example.matrix.MatrixService score 0.93 (37/40), threshold 0.80. 3 survivors shown of 3.
…
```

The whole run took 2.75 minutes with Claude Code 2.1.270 (`claude-sonnet-5`). Survivor lists are shortened here; the other three targets in the final check scored 1.00. Full reports and both versions of the test: [sample run](https://github.com/keyboardsamurai/mutagate/blob/main/docs/validation.md#sample-run-claude-java-forced-1).

<p align="center">
  <img src="https://github.com/keyboardsamurai/mutagate/raw/main/docs/img/mutagate.gif" alt="Animation: an agent's smoke test for MatrixService passes, mutagate blocks completion with score 0.26 and the surviving mutants, the agent adds boundary tests, and the score reaches 0.93." width="480">
  <br><sub>Re-enacted from the run above.</sub>
</p>

## Quick start

You need Node 22+, Git and the toolchain for your language ([list](#languages)). Run this in the top-level directory of your Git repo:

```sh
npx skills add keyboardsamurai/mutagate#skill -a claude-code --copy
.claude/skills/mutagate/scripts/mutagate install --agent claude
.claude/skills/mutagate/scripts/mutagate doctor
```

1. The first line copies the skill into `.claude/skills/mutagate`. `npx skills` sends its own install telemetry; set `DISABLE_TELEMETRY=1` to turn it off.
2. `install` adds the mutagate hooks to `.claude/settings.json`. It keeps your other hooks.
3. `doctor` checks config, toolchain, mutation tool and adapter, then runs one real mutation. With the tool and dependencies installed, this can take seconds. A tool download or cold build can take several minutes (see [Runners](#runners)). A full pass ends with `All checks passed. Restart your agent so it loads the hooks.`
4. Restart Claude Code from the repo's top-level directory. The session starts with a line like `mutagate 1.0.0-rc.1 active. runner=pitest (gradle, java). threshold 0.80. mode gate.`
5. Ask it to write a test for one production file. If the test is weak, it gets blocked with the survivors.

To see scores without ever blocking the agent, set `"mode": "advise"` in `.mutagate/config.json` (or `MUTAGATE_MODE=advise`).

<details>
<summary>Codex CLI, OpenCode, Pi and GitHub Copilot CLI</summary>

Same three steps, different skill dir:

```sh
# Codex CLI. Then open /hooks in Codex and trust mutagate (again after each install).
npx skills add keyboardsamurai/mutagate#skill -a codex --copy
.agents/skills/mutagate/scripts/mutagate install --agent codex
.agents/skills/mutagate/scripts/mutagate doctor
```

```sh
# OpenCode
npx skills add keyboardsamurai/mutagate#skill -a opencode --copy
.agents/skills/mutagate/scripts/mutagate install --agent opencode
.agents/skills/mutagate/scripts/mutagate doctor
```

```sh
# Pi. If skills add prints a different skill directory, use it in the next two commands.
npx skills add keyboardsamurai/mutagate#skill -a pi --copy
.agents/skills/mutagate/scripts/mutagate install --agent pi
.agents/skills/mutagate/scripts/mutagate doctor
```

```sh
# GitHub Copilot CLI: writes .github/hooks/mutagate.json, loaded in a trusted folder
npx skills add keyboardsamurai/mutagate#skill -a github-copilot --copy
.agents/skills/mutagate/scripts/mutagate install --agent copilot
.agents/skills/mutagate/scripts/mutagate doctor
```

OpenCode and Pi have no native way to block the agent from finishing. mutagate sends the survivors as a new message instead, and the session continues. An async report first arrives as context. If it has a wake hint and the session is idle, mutagate runs the Stop gate and starts a turn only if the gate blocks; `maxRounds` and `mode: advise` apply. Each session runs one Stop gate at a time: an allow runs one follow-up gate for waiting requests, a block drops earlier requests and wake hints during its delivery, and a Stop of the harness after the block is out runs the gate at once. Busy sessions get context only. OpenCode child sessions and sessions whose parent status cannot be found within 2 s get no wake.
</details>

**Share it with your team.** Commit the skill dir, the harness config (`.claude/settings.json`, `.codex/hooks.json`, `.opencode/plugins/mutagate.js`, `.pi/extensions/mutagate.ts` or `.github/hooks/mutagate.json`) and `.mutagate/config.json`. On macOS and Linux the hook commands use paths relative to the repo, so every clone gets the same gate. Each teammate needs Node 22+ and the toolchain. Without them, the hooks do nothing and never block.

**Update.** Run the `npx skills add` line and `install` again (Codex: trust the hooks again). If you update the skill and forget `install`, each session starts with `Hooks are from mutagate X, skill is Y: rerun … install` and the exact command.

Pinned versions, uninstall, `--agent auto`, user-wide install and Windows: [docs/install.md](https://github.com/keyboardsamurai/mutagate/blob/main/docs/install.md).

## How it works

1. **The agent writes or edits a test.** A hook sees the edit and finds the production code that test is for, by name: `PricingTest.java` → class `Pricing`, `test_pricing.py` → `pricing.py`, `pricing.test.ts` → `pricing.ts`, `pricing_test.go` → `pricing.go`, `PricingTests.cs` → `Pricing.cs`, `tests/pricing.rs` → `src/pricing.rs`. That code is the test's **target**. A Rust file with inline tests is its own test and target when the edit changes its test code. A test that the agent writes with a shell command or a generator, which no hook sees, gets the same registration when the agent stops or runs `check`: in a Git repo, mutagate compares with the state at session start, so a test that you changed before the session does not count. If the name fits more than one file, mutagate lists the candidates and the agent picks one with `run <test> --target <target>`. The hook returns in milliseconds (p95 28 ms on macOS, 77 ms on Linux ARM64).
2. **A background run mutates the target.** A separate process runs the language's mutation tool on the target file only, with only the registered tests. The result is stored with a fingerprint of the test, the target, the config and the build inputs. Any edit to those makes the result stale. The gate and `check` never use a stale result; they run the target again. A run still going when such an edit lands is thrown away, also when the edit is undone before the run ends. Other edits do not trigger runs.
3. **The agent tries to finish.** mutagate checks every target of the session. If a score is below the threshold (0.80), it blocks and sends a short report: the score, then up to 10 survivor lines with file, line, method and what changed. Survivors on lines changed since the last commit come first, marked `(changed in this diff)`. With Claude Code, a low score can also reach the agent as soon as the background run finishes.
4. **The agent improves the tests** and tries again. After 2 blocks for a low score per target (`maxRounds`), mutagate warns and lets the agent finish. Set a higher `maxRounds` to keep blocking until the score passes.

When Survivors in code the session did not change cause a block, a person can choose `scoreScope: "diff"` for future sessions.

What blocks and what does not:

| Situation | What mutagate does |
|---|---|
| Score below the threshold | Blocks, up to `maxRounds` times per target |
| The agent's tests fail or do not compile | Blocks once and asks for green tests (mutation testing needs them to pass first). Uses no round of `maxRounds` |
| No result yet when the gate's 120 s are up | Blocks once as "pending", then warns. Uses no round of `maxRounds` |
| The tool or build fails for a reason that is not the agent's | Runs it again once, then warns. Never blocks |
| The target has nothing to mutate | Passes |
| `mode: "advise"` | Reports, never blocks |

Outside Git, or with more than 1,000 changed test files at session start, mutagate sees only tests written through the agent's edit tools; the agent registers the others with `mutagate run <test>`. A Stop registers at most 20 such tests and names the rest; when the run of such a test does not fit in the gate's time, it runs in the background, as for an edit-tool write. Without a SessionStart hook (CLI only), the first Stop or `check` records the session start and registers nothing. If a write hook stops before Registration, the next root Stop or `check` uses the Session base from SessionStart to register an eligible changed test, or you can register it with `mutagate run <test> --sync` if the session has no early base.

Some survivors are **equivalent mutants**: the change makes no difference any test could see, so no test can kill them. Waive those ([Waivers](#waivers)). For Kotlin, a filter drops mutants in code the compiler generated ([Kotlin](#kotlin)).

When a below-threshold Result is followed by a pass, “no mutants to test” or an empty diff scope with fewer total mutants, also with error Results between them, the gate blocks once for that target in the session. This applies to every runner and to both exclusions and code deletion. The report names both counts: after a code deletion, stop again; for an exclusion, have a person record the reason with `mutagate waive`. Until that Stop, `check` and `run --sync` exit 1 and `status` shows the reason as unscored. The block uses no round; the next Stop applies the Result normally. An opt-out before the first Result, waivers, and more kills with an equal or higher total do not trigger it. `mode: advise` warns instead.

## Eval results

The 2026-12-08 eval sweep ran Claude Code, Codex, OpenCode, Pi and Copilot on the small task in six languages, with pinned harness versions and recorded models. All 60 cells qualified; 114 of 120 attempts passed on one macOS host.

- **Weak test on purpose** (`forced`): 30/30 cells and 59/60 attempts passed. Passing attempts include Stop block → repair → allow.
- **Normal work** (`natural`): the prompt asked for thorough tests and never mentioned mutagate. 30/30 cells and 55/60 attempts passed.

Details, failures and platforms: [docs/validation.md](https://github.com/keyboardsamurai/mutagate/blob/main/docs/validation.md).

## What's supported

✅ validated · 🟡 supported with caveats · ⏳ validation pending · ❌ unsupported

### Languages

| Language | Mutation tool | Build / test runner | You provide | Tool install | Validated |
|---|---|---|---|---|---|
| Java | [PIT](https://pitest.org) 1.30.2 | Gradle/Maven · JUnit 4/5 | JDK 11+ | automatic, SHA-256 pinned | ✅ Gradle, Gradle multi-module, Maven |
| Kotlin | PIT + junk filter ([Tier B](#kotlin)), Arcmutate ([Tier A](#kotlin), licensed) | Gradle/Maven · JUnit 4/5 | JDK 11+ | automatic, SHA-256 pinned | ✅ Gradle, Kotlin/Java mixed · ⏳ Tier A |
| Python | [mutmut](https://github.com/boxed/mutmut) 2.5.1 / 3.8.1 | pytest · pip or uv | mutmut + pytest in the project env | you | ✅ pip, uv |
| TypeScript / JavaScript | [Stryker](https://stryker-mutator.io) 9.6.1 | Jest 29 or Vitest 4 | `@stryker-mutator/core` + its test runner in the project | you | ✅ Jest, Vitest |
| Go | [gomutants](https://github.com/gomutants/gomutants) 0.7.2, gremlins 0.6.0 fallback | `go test` | Go 1.26+ | automatic, cached | ✅ nested-package module · 🟡 [scoping caveats](#runners) |
| C# | Stryker.NET 5.0.0 | `dotnet test` · xUnit | .NET SDK 10 | automatic, cached | ✅ xUnit · 🟡 [slow cold builds](#runners) |
| Rust (experimental, opt-in) | [cargo-mutants](https://mutants.rs) 27.1.0 | `cargo test` | Rust 1.88+ | automatic, cached (`cargo install`, needs network) | ⏳ add `"rust"` to [`languages`](#configuration) · 🟡 [package-wide tests](#runners) |

Install the tools you provide yourself:

```sh
pip install mutmut pytest                                          # Python with pip, in the project venv
uv add --dev mutmut pytest && uv sync                              # Python with uv
npm i -D @stryker-mutator/core@9 @stryker-mutator/jest-runner@9    # TS/JS with Jest (Vitest: @stryker-mutator/vitest-runner@9)
```

### Existing repositories

In the [12-repository sample](https://github.com/keyboardsamurai/mutagate/blob/main/docs/validation.md#existing-repository-sample), default name matching produced scores for Java with Maven, Go, and Python tests named after their modules. Java with Gradle is covered by the fixtures. A Python test named for a behavior or class can remain unresolved even in a supported `src/` layout. **34 of 40 Python files** in the sample had no Target. For a Click test, mutagate gives this hint.

```text
mutagate: target unresolved for tests/test_types/test_convert_type.py. Candidates: none. Select with mutagate run tests/test_types/test_convert_type.py --target <target>.
```

With only this test in the Session, Claude PostToolUse gives the hint and exits 0. `status` prints the hint and exits 0 (`status --json` gives `[]`). `check` exits 1 because it has no Target to check. Claude Stop warns and exits 0. A direct `run <test> --sync` exits 1 before a Runner starts.

For that Click test, use `mutagate run tests/test_types/test_convert_type.py --target src/click/types.py`. The choice lasts for the Session; there is no persistent target map. Each choice scores one file, so a behavior test that covers several modules needs deliberate Target choices.

On the sampled Kotlin, TypeScript and C# library repositories, the mutation tool did not reach mutation execution: unresolved tests or Runner/build failures prevented a score. See the [failure families and sample limits](https://github.com/keyboardsamurai/mutagate/blob/main/docs/validation.md#existing-repository-sample).

### Harnesses

| Harness | Connected through | When the score is too low | If the agent tries to edit a waiver or mutagate config file |
|---|---|---|---|
| [Claude Code](https://claude.com/claude-code) | hooks in `.claude/settings.json` | blocks the finish | asks you |
| [Codex CLI](https://developers.openai.com/codex) | hooks in `.codex/hooks.json` (trust them in `/hooks`) | blocks the finish | denied |
| [OpenCode](https://opencode.ai) | plugin `.opencode/plugins/mutagate.js` | sends survivors, session continues | denied |
| [Pi](https://pi.dev) | extension `.pi/extensions/mutagate.ts` | sends survivors, session continues | denied |
| [GitHub Copilot CLI](https://github.com/github/copilot-cli) | hooks in `.github/hooks/mutagate.json` (trusted folder) | blocks the finish | denied |

Live eval results (`npm run eval`), both the `natural` and the `forced` scenario. These records come from the eval tasks, with whole-Target scores; they do not measure existing-repository coverage.

These records are evidence for `scoreScope: "target"`. Diff scope is checked by real-tool integrations for all six Runner families (including Kotlin and Rust); live diff eval scenarios are [deferred to 1.1](https://github.com/keyboardsamurai/mutagate/issues/139):

| Harness | Java | Kotlin | Python | TypeScript | Go | C# |
|---|---|---|---|---|---|---|
| Claude Code | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Codex CLI | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| OpenCode | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Pi | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Copilot CLI | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |

✅ both scenarios passed · ⏳ a scenario is missing · ❌ gap in mutagate or the harness. Each scenario runs twice and passes when one run passes ([ADR-0011](https://github.com/keyboardsamurai/mutagate/blob/main/docs/adr/0011-live-eval-local-two-runs-per-cell.md)). The 2026-12-08 sweep passed 114/120 attempts. Six cells passed one of two: `claude-kotlin-natural` (Bash-written unresolved test), `copilot-java-forced` (omitted targets), `copilot-typescript-natural` (missing `--target` value triggered a CLI defect, fixed after the sweep), `pi-java-natural` (omitted application target), `pi-python-natural` (omitted main target) and `pi-csharp-natural` (omitted Program target). Records: [test/evidence](https://github.com/keyboardsamurai/mutagate/blob/main/test/evidence/README.md).

Limits per harness:

- OpenCode passes only its write, edit, patch and apply_patch tools to mutagate; Pi only write and edit.
- OpenCode and Pi need a session that stays open (interactive, `opencode serve`, `pi --mode rpc`). One-shot `opencode run` and `pi -p` cannot take the follow-up message.
- `claude -p` without streaming input waits for the background run after each test write.
- Pi drops an async report if you switch sessions before it arrives.
- Pi can deliver a hint after the agent deleted or renamed the test file that the hint names: Pi cannot take back a message that is in its queue.

### GitHub Copilot CLI

A test edit starts a background run; its report reaches the agent with its next edit or shell call. When the agent stops, the gate works for up to `gateBudgetSec` (120 s) of the 600 s `agentStop` timeout and blocks like Claude Code; if it is still busy at 570 s, it allows and stops its runs. Copilot also runs the hooks in `.claude/settings.json`; mutagate keeps those calls inert (payload `timestamp`), and without a Copilot hook file the session starts with `mutagate inactive under Copilot`.

- `-p` and text mode show nothing while the gate waits. When the gate allows, its messages (round cap, warnings, `advise` reports) are progress lines that the model does not see; `status` shows the scores.
- Subagent edits are gated when the root agent stops. CLI calls in a subagent's shell do not join the root session.
- `install` refuses a second scope. A blocking `agentStop` hook of another tool that runs after mutagate's replaces mutagate's reason.
- Copilot sandbox sessions are not supported (`mutagate inactive: cannot write …`). VS Code is not supported.
- Copilot on Windows is experimental. The cloud coding agent is inert unless `"copilotCloud": true` (experimental).

Details: [docs/copilot.md](https://github.com/keyboardsamurai/mutagate/blob/main/docs/copilot.md).

## Configuration

Put shared settings in `.mutagate/config.json` and commit it:

```json
{"schema":1,"mode":"gate","threshold":0.8,"maxRounds":2,"countNoCoverage":true}
```

| Key | Default | What it does |
|---|---|---|
| `schema` | `1` | Version of the config format. Only `1` is valid. |
| `mode` | `"gate"` | `"advise"` reports scores but never blocks. |
| `threshold` | `0.8` | Minimum score per target, from 0 to 1. |
| `scoreScope` | `"target"` | `target` scores the whole Target; `diff` selects mutants on lines changed against the Session base commit. |
| `maxRounds` | `2` | Blocks for a score below the threshold per target before mutagate warns and lets the agent finish. The one-time pending and failing-tests blocks do not count. With `0`, a low score never blocks; `mode: "advise"` turns every block off. |
| `maxSurvivors` | `10` | Survivor lines per report. Reports also stop at 1,800 characters. |
| `countNoCoverage` | `true` | Counts mutants on lines no registered test runs. With `false`, the score covers only lines the tests reach, so it measures how well the tests check what they run. Uncovered mutants are still listed. |
| `runBudgetSec` | `300` | Time limit for one mutation run. Use `600` for C# cold builds and for Rust files with many mutants. |
| `gateBudgetSec` | `120` | Time limit for the check when the agent tries to finish. |
| `gateWaitSec` | `60` | How long that check waits for a run already in progress. |
| `testGlobs` | `[]` | Globs that mark test files. A nonempty list replaces the built-in naming rules. A match is a test only if its extension has a language (`.java .kt .py .go .cs .rs .ts .tsx .js .jsx .mjs .cjs .mts .cts .vue .svelte`); mutagate ignores other matches, for example `__tests__/data.json`. |
| `mainRoots` | `[]` | Extra Java/Kotlin source roots besides the source-set layouts listed under [Runners](#runners). For Python, extra directories that mutmut gets in its copy, for example test data outside the project. |
| `exclude` | `["**/generated/**", "**/build/**"]` | Files mutagate ignores completely. |
| `languages` | all except Rust | Languages mutagate acts on: `java`, `kotlin`, `python`, `typescript`, `go`, `csharp`, and `rust` (experimental, opt-in, outside the stable surface). A list replaces the default: `["rust"]` turns on Rust alone, so add the other languages of the project to it. |
| `gateSecondaries` | `false` | Also gates the other production files a test imports, not only its target. Not for Go or C#. |
| `kotlinTier` | `"auto"` | `"A"` or `"B"`, see [Kotlin](#kotlin). |
| `goRunner` | `"auto"` | `"gomutants"` or `"gremlins"`, see [Runners](#runners). |
| `goTags` | `""` | Go build tags, comma-separated. |
| `allowAgentWaivers` | `false` | Lets agents approve their own waivers. Config files stay guarded. |
| `copilotCloud` | `false` | Experimental, outside the stable surface: can change or go in a minor version. Runs mutagate in the GitHub Copilot cloud coding agent. Without it, its hook calls do nothing. |

Where settings come from, strongest first: command-line flags (`--run-budget-sec 600`), environment variables (`MUTAGATE_RUN_BUDGET_SEC=600`), the project's `.mutagate/config.json` (or the file `MUTAGATE_CONFIG` names), your user config `~/.cache/mutagate/config.json`, then the defaults. If the config is invalid, mutagate warns once per session and uses only the defaults; `check` and `doctor` name the error. mutagate ignores a key that it does not know and applies the rest; `doctor` and `check` name it (`unknown config key: treshold in <file>`), and their exit codes do not change.

A person sets the policy by editing these config files manually. The PreToolUse hook guards the whole project and user config files that mutagate reads, including a project file selected by `MUTAGATE_CONFIG` and the user file in a relocated cache root. Claude Code asks you for permission; Codex, OpenCode, Pi and Copilot deny the edit and tell the agent to improve the tests. The guard follows symlinks and ignores case on macOS and Windows, as the Waiver guard does. `allowAgentWaivers` does not turn config protection off. Shell writes stay outside this guard; it is not a security sandbox. `install` and `uninstall` still write harness hook config and adapters. A threshold flag or environment override on one `run` does not change the config of the next Stop: a Result made with different config is Stale there.

### Score scope

`scoreScope: "target"` is the default: every eligible mutant in the Target counts. With `"diff"`, the score counts mutants on current lines changed against the commit that was HEAD at the first SessionStart. Commits during the session do not move that base. Work uncommitted at SessionStart counts as changed; a file absent from the base commit has all lines in scope. A mutant whose reported span includes a changed line is in scope. Mutants whose locations are unknown stay in scope with a warning.

The report lists in-scope Survivors first. `Whole Target: <score> (<killed>/<total>)` gives whole-Target figures for a complete normalized outcome, and `Outside scope (information only)` lists other Survivors. The threshold applies to the selected score. The raw mutant inventory, Waiver IDs and the one-time mutant-drop check remain whole-Target. Every Runner still mutates the whole Target, so diff scope does not make runs faster.

A complete run with no eligible mutant on changed lines gives `unscored: no mutants on lines changed since the Session base commit`, with no obligation and exit 0. Thus a test-only session has no obligation in diff mode, including edits to inline Rust tests. This is not a scored pass or evidence of whole-Target test quality. A failed or incomplete run cannot become empty. Every diff Result carries `scope: "diff"`; only complete normalized outcomes carry `whole_target`. An incomplete in-scope pass becomes unscored; an in-scope below Result still blocks.

When the comparison is unavailable, the report says `diff unavailable: <reason>; scoring the whole Target`. Reasons include an absent, late, disabled, invalid or unknown-provenance Session base, no Git or no base commit, a missing commit object, and an unreadable or unsuitable Target or Git diff. Start a session with the SessionStart hook to record an early base; switching an existing target-mode session to diff cannot establish its earlier provenance. A missing base at resume or compact is late. A fallback Result is not retried by itself when Git recovers; it stays until a Fingerprint input changes. Cached diff Results use the comparison stored by their run, so reading their score starts no Git process.

A person sets the policy in config, with `--score-scope diff`, or with `MUTAGATE_SCORE_SCOPE=diff`. Install location still uses `install --scope project|user`. Agents improve tests for in-scope Survivors and leave the score policy to the person.

## Commands

The agent runs these through the skill; you can run them too. `<skill>` is the skill dir from the Quick start. Every command takes `--repo <dir>` and `--help`.

| Command | What it does |
|---|---|
| `<skill>/scripts/mutagate run <test> [--target <target>]` | Starts a background run for a test. `--target` picks the target when the name fits several files; the choice lasts for the session. |
| `run <test> --sync [--json]` | Runs now and prints the report. A target still pending (its source changed during both attempts, or another run held it past the run budget) prints no report but the gate's message `mutagate: <target> results pending; run <skill>/scripts/mutagate check --wait <gateBudgetSec>`; with `--json` it prints `{"target": …, "status": "pending", "message": …}`. |
| `check [--wait <sec>] [--json]` | Checks every target in the session, like the gate at finish. Reuses finished results and waits for running ones. `--wait` allows more time than the default 120 s. |
| `status [--json]` | Scores, stale targets, survivors with their ids, waivers, tests without a target, and production edits no test covers. |
| `detect` | Shows what mutagate found: harness, language, build tool, runner, Kotlin tier (JSON). |
| `doctor [--json]` | Checks the setup and runs one real mutation. Also warns (without failing) when your harness version differs from the tested one, or when the installed hooks are from another mutagate version. For Copilot it warns about a missing or second hook file or a skill copy of another version, and fails when the cache root is not writable. |
| `waive <id> --reason <text>` | Proposes a waiver. See [Waivers](#waivers). |
| `install` / `uninstall` | Adds or removes the hooks. `--agent claude\|codex\|opencode\|pi\|copilot\|auto`, `--scope project\|user`. |
| `version` / `--version` | Prints `mutagate <version>`. |

Exit codes of `run --sync` and `check`:

| Exit | Meaning |
|---|---|
| 0 | Pass or no obligation: a target with nothing to mutate, or a complete known empty diff scope after any mutant-drop block. `run`, also without `--sync`: the config turns off the language of the test |
| 1 | Below the threshold, still pending, unscored, or no targets in the session. `run`, also without `--sync`: the test has no single target (no candidate, or more than one) |
| 2 | Wrong usage |
| 3 | A run ended in an error, or the infrastructure failed |
| 128 + signal | Interrupted (Ctrl-C, SIGTERM, SIGHUP) after a tool started. mutagate stops the tool and its child processes first. |

Hooks never fail the agent's session: on any internal error they exit 0. They use exit 2 only to block.

## Waivers

An equivalent mutant can never be killed, so it would hold the score down forever. A waiver removes it from the score.

- The agent proposes: `mutagate waive <id> --reason "<why no test can see this>"`. `status` lists the ids.
- A person approves: run the same command with `--apply`, or edit `.mutagate/waivers.json`.
- Agents cannot approve their own waivers. `--apply` is refused in an agent session, and a hook stops the agent from editing `waivers.json` (Claude Code asks you; the other harnesses deny it). The hook compares real paths, so it also stops a write through a symlink, and on macOS and Windows it ignores case. `allowAgentWaivers: true` turns this off. This guards the workflow; it is not a security sandbox.
- A waiver is tied to the file, line, method and kind of change. If the code moves, the waiver no longer applies, and the report says so.
- If `waivers.json` is invalid, no waivers apply and the report warns about it.

## Runners

All languages: your build files and mutation-tool configs are never changed, and `dist/` is never searched for targets. Go and C# runs use their own scratch config and reports and ignore any config of yours. A test that fits no target, or more than one, is not gated: mutagate lists the candidates, and the gate checks the test only after `run <test> --target <target>`.

### Runner limits

If the mutation tool reports failing or non-compiling tests, run the project's own test command. If that command passes, leave the tests as they are and tell the user: the mutation tool could not run them as the build does. The error still blocks once, then allows with a warning. For example, PIT does not yet pass Maven Surefire `argLine` or Gradle `test.jvmArgs` to its child JVMs; tests that need those settings can pass in the build and fail in PIT ([#126](https://github.com/keyboardsamurai/mutagate/issues/126)).

**Java and Kotlin**

- A target is a top-level class, interface or object. A nested class is part of the target of its outer class: `OrderBuilderTest` or `--target <package>.Order` for `Order.Builder`. Comments and strings do not count.
- Production roots include `src/main/`, `src/<set>/java/` and `src/<set>/kotlin/` when `<set>` does not contain `test` (case-insensitive only for this check), and the reviewed Ktor flat layouts `common/src/`, `jvm/src/` and `jvmAndPosix/src/`. A `<set>/java/` or `<set>/kotlin/` path below a flat root's `src/` uses the source-set rule alone. This includes custom source-set names such as `commonJvmAndroid`. Use `mainRoots` for other layouts. Test globs and generated-file exclusions still apply.
- A source set that holds tests or benchmarks without `test` in its name (`src/it/java`, `src/jmh/java`, …) counts as production; put it in `exclude` or `testGlobs`.
- Name matching selects a class only in the test's module: the nearest ancestor directory with `pom.xml`, `build.gradle` or `build.gradle.kts` in the repo file list, or the repo root if there is none. A name match in the test's module wins, also a weaker one (a prefix) over an exact match in another module. With no match in the test's module, a matching class in another module stays a candidate in the unresolved hint. A module with no build file of its own (a Gradle subproject that the root configures, a custom build file name) counts as part of the module above it. Use `--target` for a test that exercises another module through a dependency; that choice lasts for the session.
- An explicit import (or Kotlin alias) of the same simple name permits a name match when it binds that target and vetoes it otherwise. With no explicit binding, a match in the test's package takes precedence over wildcard imports; otherwise a wildcard vetoes only when the production scan finds another class of that name in its package. Single Java static imports also bind their last name: a same-named static field or method can therefore veto a match; the owner's source is not inspected to distinguish it from a nested type. Static wildcard imports do not veto. Import whitespace and comments are accepted; strings and comments alone do not import. Imports and same-package classes do not select a target without a name match; `--target` still overrides the veto.
- mutagate gets the classpath from your Gradle or Maven build (wrappers included) without editing it. PIT's tool dependencies do not enter the test classpath.
- The test settings of the build are not passed to PIT: JVM arguments (Surefire `argLine`, Gradle `test.jvmArgs`), system properties and environment variables. Tests that require them can report a red baseline even when the build's test task passes. The same holds for a test that needs a library that only PIT's tool jars supplied.
- A Kotlin/JVM `main` compilation with code in `src/shared/kotlin/` is tested with real PIT (weak score 0, strong score 1). Resolution alone does not add support for arbitrary Gradle compilations or Kotlin Multiplatform builds: the sampled OkHttp build still fails at Gradle Isolated Projects, with a tool error that warns and does not block.
- On the frozen 80-file JVM sample of [#29](https://github.com/keyboardsamurai/mutagate/issues/29), the source-set rule adds 16 correct targets and no wrong additions. Together with the module rule it resolves 52 files, up from 39: three earlier selections are lost, including one valid cross-module Gson test that now needs `--target`. One wrong prefix selection is corrected to `CertificatePinner`. These are resolution gains, not new scores or changes to the frozen results.
- If JUnit 5's `junit-platform-launcher` is not declared, mutagate resolves the version that matches your JUnit.
- Only one Maven or Gradle compile per repo runs at a time, so mutagate's own runs never compile over each other.
- PIT checks classpath write stamps before and after the mutation run. If a build changes them, mutagate checks the build and tries once more within the same deadline. A second change gives an infrastructure error: run it again when no build runs. An entry the stamp cannot read counts by its own file metadata, or a constant if that also fails. The write walk stops at 200,000 entries (all classpath files and directories together) or 64 levels and uses a constant for the whole stamp; past that limit a build during the run is not detected. Changes behind unreadable entries, beyond those limits, or writes that restore both the bytes and their stamp (size, mtime, ctime and inode) cannot be detected.
- Maven caveat: the compile step writes `target/`. Concurrent builds can still read half-written classes during compilation. Run it again when no other build runs, or use `mvn clean test`. Maven can also accept stale classes when source timestamps are restored.
- PIT does not change a non-null Kotlin return value to null. So a Kotlin function that only returns an object or an array (a typical controller) has few mutants.

**Python**

- With uv (`uv.lock`, or `[tool.uv]`, `[dependency-groups]` or `uv_build` in `pyproject.toml`), mutagate uses `uv run --no-sync`. Run `uv sync` first.
- mutmut runs on a copy of the project, so your working tree is never mutated. src layouts work.
- mutmut 3 runs the tests in its own `mutants/` copy. mutagate puts the scoped inputs of the project in it (see `mainRoots` and `exclude`; not docs, reports, hidden directories or files above the project root), so a `conftest.py`, `pytest.ini` or `tox.ini` above the tests works. mutmut 3 needs the Python project at the repo root: a project in a subdirectory gives an error or an unscored result.
- `conftest.py` and `__init__.py` are never treated as tests.
- mutmut 3 does not mutate decorated functions (except `@staticmethod` and `@classmethod`), for example FastAPI or Flask routes. A target with no eligible mutants, including declarations only or methods the tool cannot mutate, is Final unscored with "no mutants to test": `run --sync` and `check` exit 0 and it has no gate obligation. This is not a measured passing score. mutagate disables coverage-only generation; mutable code that the tests do not reach still has mutants and keeps its gate obligation. The one-time block after a drop in mutant count still applies.

**TypeScript and JavaScript**

- Stryker comes from your project's dev dependencies. mutagate installs nothing into the project.

**Go**

- With `goRunner: "auto"`, mutagate uses gomutants (cached or on PATH), installs it if missing, and falls back to gremlins.
- gomutants 0.7.2 builds with Go 1.26.10 or later. With an earlier Go, `go install` downloads that Go version (`GOTOOLCHAIN=auto`, the default).
- gomutants mutates only the target file and skips the other `Test…` functions in the package. `Example` and `Fuzz` functions in other files of the package may still run.
- gremlins mutates one file but runs the package's tests. With gremlins 0.6.0 the directory name must match the package name, or build failures count as killed mutants. gremlins sets the timeout of a mutant from its coverage run (mutagate runs that uncached, coefficient 10); in a package that compiles much longer than its tests run, mutants can still time out and count as killed.
- A test targets a file of its own directory: the file of its name or the longest file name that its name starts with (`service_api_test.go` → `service.go`), else the one source file of the package, else it lists the package's files. A file of the same name in another package does not count. A test whose directory has no source file is unresolved. `--target` takes only a file of the test's directory (else exit 2): gomutants runs a test only against its own package.
- Only tests in the package of a target run against its mutants. A test in another package (for example an integration test in `cmd/` that calls the handlers in `internal/api`) does not count for those handlers: write a test in their package. `check` and `status` name each edited production file that no test targets.
- Never mutated: `*.pb.go`, `*_gen.go`, `zz_generated*.go`, `mock_*.go`, `*_mock.go`.
- Build outputs at the module root (`bin/`, `*.out`, `*.test`, `*.exe`, executables without an extension) never make results stale.
- Options: `goRunner`, `goTags` (also `MUTAGATE_GO_RUNNER` and `--go-tags`).

**C#**

- The first build is cold and takes 2–5 minutes. Set `"runBudgetSec": 600`. Later runs reuse a persistent scratch copy and are much faster.
- mutagate uses the nearest `.csproj` of the source and of the test (one project per directory). Project references never pick a target; if the target is unclear, pass `--target`.
- Tests are selected with `FullyQualifiedName~<namespace>.<class>` for each registered test class. This matches substrings: `PricingTests` also runs `PricingTestsExtra`.
- Test projects (they reference Microsoft.NET.Test.Sdk, MSTest.Sdk, xunit, nunit or mstest, or set `<IsTestProject>true`) never give targets.
- Only the target file is mutated, at Stryker's `Standard` level, without string mutations. Mutants Stryker marks as ignored do not count.
- A mutant that does not compile (for example CS0165, a local variable that is not assigned) does not count. If no mutant of a target compiles, the target is unscored: Stop allows with a warning, and `check` exits 1.
- Never mutated: `*.Designer.cs`, `*.g.cs`, `*.g.i.cs`, `Migrations/*.cs`. `StrykerOutput/` and `TestResults/` are ignored.
- With central build output (`UseArtifactsOutput`), exclude it so build files do not make results stale: `"exclude": ["**/generated/**", "**/build/**", "artifacts/**"]`.

**Rust** (experimental, opt-in until the live eval validates it; [ADR-0026](https://github.com/keyboardsamurai/mutagate/blob/main/docs/adr/0026-rust-inline-tests-and-cargo-mutants.md))

- Turn it on in `.mutagate/config.json`: `{"languages": ["rust"]}` (add the other languages of the repo). Without it, hooks ignore `.rs` files and `doctor` asks for no Rust tools.
- `tests/<name>.rs` resolves to `src/<name>.rs` or `src/<name>/mod.rs` of the same crate (the nearest `Cargo.toml`), `src/<name>/tests.rs` to `src/<name>.rs`, and `src/tests.rs` to `src/lib.rs` or `src/main.rs` (with both, the one that declares `mod tests;`). A crate with one source file resolves to it. A match in another crate does not count: the test is unresolved and lists the crate's files, also when the crate has one. Other tests are unresolved too. A `--target` in another crate, or a test beside a `Cargo.toml` with no `[package]`, is unscored, not a pass.
- A file with inline tests (`#[cfg(test)]` or `#[test]`) is its own test. A write registers it when it changes the test code against `git diff HEAD` (an untracked file, or a repo with no commit or no Git: each write). A write that changes only production code does not. `mutagate run src/<name>.rs` registers it at once. `run src/<name>.rs --target <file>` adds `<file>` as its target. The file stays its own target: its result with no mutant then passes (its tests check other files), and after an edit that gives it mutants, weak inline tests block again. `--target` takes any production `.rs` file of the crate. A file with only test code (`src/<name>_test.rs` under `#[cfg(test)] mod <name>_test;`, or one that starts with `#![cfg(test)]`) is a test file like `tests/<name>.rs`, and no Target or candidate for other tests; `#[cfg(test)] mod <name>_test;` alone makes no file its own test. A target with no mutant passes when `exclude_globs` in `.cargo/mutants.toml` excludes it, or cargo-mutants mutates the file (`--list-files`), it holds no tests, the test names it or `--target` chose it (not only as the one source file of its crate or `src/tests.rs` to the crate root), and it declares no module (`mod ops;`, also with `#[path]`; not one whose `<dir>/ops.rs` or `<dir>/ops/mod.rs` `exclude_globs` excludes) and is no `src/calc/mod.rs` or `src/lib.rs` whose module files cargo-mutants mutates; else it is unscored. `exclude_re` and `#[mutants::skip]` pass only a target that the test names or `--target` chose. `examine_globs` has no effect: mutagate passes `--file`.
- Each mutant runs all tests of the package, doctests included, not only the registered tests. So tests you did not write also count, and the score is the package's, not one test file's.
- Time grows with the mutant count: each job builds the dependencies once (a cold build), then needs about 1 to 2 s per mutant. mutagate passes `--jobs min(4, CPUs/4)`. At one job, about 175 mutants fill 300 s; `doctor` prints the estimate for your host. Raise `runBudgetSec` for larger files.
- cargo-mutants copies the workspace and builds the copy. mutagate never passes `--in-place`, keeps the copy and the output in its cache, and does not touch `target/`. At the run deadline it stops cargo-mutants with SIGTERM 5 s early, so no cargo or test process is left.
- Failing tests in the unmutated tree block once and name the failing test. A build failure blocks once only when a compiler error (`--> path:line:col` of the error or of its `note:` or `help:`) is in a file of the session or a test file, by its exact path. A failing `build.rs` or dependency fails open.
- Limits: a test of a file whose code comes from `pub use`, `include!` or a macro passes with no mutant.
- Not supported: nextest, `--test-workspace`, and cargo features other than what `.cargo/mutants.toml` sets. An edit to a path dependency of a workspace member does not make a result stale, and a `build.target-dir` in `.cargo/config.toml` stays in effect, so all jobs build in it.

**Property-based tests** (Hypothesis, jqwik, fast-check, rapid, FsCheck) work as they are. Pin the seed and cap the number of examples in the test: results are cached per fingerprint, a mutant that times out counts as killed, and the run budget must cover every example for every mutant. Name the file after the module (`test_<module>_props.py`, `FooPropertyTest`) or pass `--target`. `status --json` shows `timed_out`.

**Where tools come from.** mutagate looks in `~/.cache/mutagate/tools/<name>@<version>/`, then on PATH, then installs: PIT jars from Maven Central (SHA-256 pinned in `references/jars.json`), gomutants or gremlins with `go install`, Stryker.NET with `dotnet tool install`, cargo-mutants with `cargo install --locked` (a cargo-mutants on PATH counts only at the pinned version).

**Proxy and offline setup.** The jar download does not use `HTTP(S)_PROXY`. Behind a proxy or offline, fetch the jars once with the helper (it uses curl), then turn off downloads:

```sh
node <skill>/scripts/cache-jars.mjs   # optional: --base-url https://repo.maven.apache.org/maven2, or --tier-a
export MUTAGATE_OFFLINE=1
```

`MUTAGATE_OFFLINE=1` stops mutagate's downloads. Your build tool may still fetch dependencies, and `doctor` skips or fails its NuGet check for .NET.

**Not supported:** .NET Framework, F#, VB.NET, go-mutesting v2, mutating only the lines of a diff.

## Kotlin

The Kotlin compiler generates code you never wrote, and mutants in that code would show up as survivors no test can kill.

**Tier B** (default, free) uses PIT with a filter for these mutants: PIT's own Kotlin filter, source-aware checks and the rules in `references/kotlin-junk.yaml`. For example, it drops mutants in the generated `equals`, `hashCode`, `toString`, `componentN` and `copy` of a `data class`, but only when it can prove the class is a top-level data class. Explicit overrides and unclear cases stay in the score. Mutants at the call sites of inline functions are not filtered. [Measurements](https://github.com/keyboardsamurai/mutagate/blob/main/docs/validation.md#kotlin-filter-corpus).

**Tier A** uses the licensed Arcmutate Kotlin plugin instead; it is not validated. mutagate switches to it when `arcmutate-licence.txt` is in the repo root, `ARCMUTATE_LICENCE` is set, or `kotlinTier` is `"A"`. You bring the license; the plugin is not bundled.

## Sessions

mutagate tracks targets per agent session, so the gate checks only what this session touched. Hooks take the session id from the harness. CLI commands the agent runs join the same session on their own, through `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `COPILOT_AGENT_SESSION_ID` (Copilot CLI), or `MUTAGATE_HOOK_SESSION` (set for OpenCode and Pi). In a Copilot CLI shell (`COPILOT_CLI` set), `waive --apply` is refused as in any agent session. Copilot hooks use the Git top level as the repo; so do `run`, `check`, `status` and `waive` in the Copilot root agent shell, with a `run` test path relative to the shell's directory, else to the Git top level. Without hooks, export one `MUTAGATE_SESSION=<any id>` so `run` and `check` in different shells share a session.

In a Git repo, the root Stop and `check` also register the tests that came into the tree during the session and that no hook saw: a shell write, an agent commit, a pull, a merge, a switch to a branch that contains the commit of the session start, a `git stash pop`, and a test that another session or you wrote. The session that stops answers for them. After a rebase, a `git reset`, or a switch to a branch without that commit, a file counts only when it also differs from that commit, and the tests in the agent's commits do not count. Files that the repo file list drops (`exclude`, hidden folders, `node_modules`, `build`) do not count. A resumed session keeps the state of its first start, so what you changed between its two runs counts as changed in the session. A formatter or codemod that rewrites test files in the session (`prettier --write`, `gofmt -w`, `cargo fmt`, `spotless:apply`) makes them changed too, because their bytes changed; a mode change that is not staged (`chmod +x`) does not. A file that was changed at the session start does not count while it is over 10 MB. A test that a shell command writes in a submodule or a nested repo is not found. When a Git call hangs for 3 s, the session stops looking for such tests.

## Cache, logs and housekeeping

- Everything mutagate stores lives in `~/.cache/mutagate/` (or `$XDG_CACHE_HOME/mutagate`, `CLAUDE_PLUGIN_DATA`, Windows `%LOCALAPPDATA%\mutagate`). Each repo gets a data dir `repos/<sha1 of repo path>/`.
- Run logs: `<data dir>/logs/<target>.log`, the one before as `.prev.log`. `MUTAGATE_TRACE=1` writes every hook decision to `<data dir>/trace.jsonl`. `MUTAGATE_DEBUG=1` keeps the tool's report dirs and verbose PIT output.
- Once a day, a session start cleans up in the background. It deletes report dirs after 24 h, session state and results unused for 14 days, and data dirs of repos that no longer exist. It rotates `trace.jsonl` at 10 MB. It skips data dirs that are in use and never touches downloaded tools and jars.
- In a Git repo, mutagate looks for targets only in files Git lists (tracked, or untracked and not ignored). Fingerprints still include ignored files, so a changed generated input still makes a result stale.
- Repo scans skip directories mutagate cannot read, virtual environments, `htmlcov/`, `test-results/`, `.coverage`, `.DS_Store`, `Thumbs.db` and editor swap files.
- `install` records the Node it ran with in `scripts/.node-path` (gitignored). The hooks look for Node in `MUTAGATE_NODE`, then that file, then PATH, so a Node upgrade does not break them. If they only find Node older than 22, they stay off and the session start says so.

## Security and privacy

mutagate sends no telemetry and uploads nothing. It downloads only missing tools, as listed in [Runners](#runners); `MUTAGATE_OFFLINE=1` turns that off. The hooks run your build and your tests with your permissions, with Claude Code, Codex, OpenCode and Pi outside the agent's sandbox; in a Copilot sandbox mutagate is inactive. Details: [SECURITY.md](https://github.com/keyboardsamurai/mutagate/blob/main/SECURITY.md).

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| No `mutagate … active` line at session start | Hooks not installed, or the agent was not restarted | `<skill>/scripts/mutagate doctor`, then restart the agent |
| Codex never runs the hooks | Codex does not run new or changed hooks until you trust them | Open `/hooks` in Codex and trust mutagate (after every install) |
| Claude ignores the hooks | Claude started in a subdirectory and did not load the root `.claude/settings.json` | Start `claude` in the repo's top-level directory |
| `Hooks are from mutagate X, skill is Y: rerun … install` at session start, or `WARN <harness> <scope> install` in doctor | The skill was updated, but `install` did not run again | Run the command the message names. Codex: trust mutagate in `/hooks` again |
| Copilot never runs the hooks | The folder is not trusted, or a policy allows only managed hooks | Trust the folder (`copilot -p`: `--trust-folder`), or ask your admin to allow repo hooks |
| `mutagate inactive: cannot write <path>` under Copilot | The Copilot sandbox blocks the cache root | Run Copilot without its sandbox |
| GitHub Copilot denies every file edit in a repo with a Claude install | `.claude/settings.json` has hooks from an older mutagate, which fail when a clone has no skill dir, Git or Node | `<skill>/scripts/mutagate install --agent claude`, then commit `.claude/settings.json` |
| `mutagate inactive: hooks run Node …; need 22+` | The hooks found Node older than 22 | Set `MUTAGATE_NODE=/path/to/node22`, or run `install` again under Node 22+ |
| `jar download failed` or `offline: missing …` | No access to Maven Central | See [Proxy and offline setup](#runners) |
| C# result: run budget exceeded | Cold `dotnet` builds take 2–5 min | `"runBudgetSec": 600` in `.mutagate/config.json` |
| Rust tests register nothing, `run` says `language disabled by configuration`, or doctor fails `runner detected` in a Rust repo | Rust is opt-in | Add `"rust"` to `languages` in `.mutagate/config.json` |
| Rust result: run budget exceeded | The file has more mutants than the run budget allows | Raise `runBudgetSec`; `doctor` prints how many mutants fit |
| Python with uv: mutmut missing or `uv run` fails | The project env is not synced | `uv add --dev mutmut pytest && uv sync` |
| `WARN <harness> version: X differs from tested Y` | Your harness version differs from the one mutagate was tested with | Nothing to do; doctor still passes. Tested versions: `<skill>/references/versions.json` |
| Anything else | | `MUTAGATE_TRACE=1`, then read `<data dir>/trace.jsonl` and `<data dir>/logs/<target>.log` |

For bug reports, attach the output of `doctor --json` and `status --json`.

## Links

[Evidence, platforms and limitations](https://github.com/keyboardsamurai/mutagate/blob/main/docs/validation.md) · [Sample run](https://github.com/keyboardsamurai/mutagate/blob/main/docs/validation.md#sample-run-claude-java-forced-1) · [Install details](https://github.com/keyboardsamurai/mutagate/blob/main/docs/install.md) · [Security](https://github.com/keyboardsamurai/mutagate/blob/main/SECURITY.md) · [Third-party tools](https://github.com/keyboardsamurai/mutagate/blob/main/THIRD_PARTY.md) · [Changelog](https://github.com/keyboardsamurai/mutagate/blob/main/CHANGELOG.md) · [Contributing](https://github.com/keyboardsamurai/mutagate/blob/main/CONTRIBUTING.md)

<img src="https://github.com/keyboardsamurai/mutagate/raw/main/docs/img/mutie_mascot.png" alt="Mutie, the mutagate gatekeeper" width="80" align="center">
