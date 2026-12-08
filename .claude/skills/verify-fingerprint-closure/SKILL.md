---
name: verify-fingerprint-closure
description: Check mutagate Fingerprint inputs with real mutation tools after changing project selection, workspace resolution or a Runner.
---

# Verify Fingerprint closure

Full integration verification measured at `f49ed7e`, on macOS with Node 22.17.1 and JDK 21.0.2. Coverage sync: `32e2933`; its covered code is identical to the measured revision. All 13 anchors resolve.

Full: 19 rows, 7 closed and 12 with no file to blank, 0 skipped (144.84 s). Mutants: 9 single-file witnesses and 2 private-input witnesses across 8 mutants, 0 skipped (103.82 s). The full run includes the default rows. The resolver changes since the prior sync select non-main JVM source roots and veto contradicted name matches; module boundaries and explicit choices retain their rules. They do not change Runner reuse or Fingerprint input selection. The language tests and the Kotlin shared-source diff interaction cover those choices.

An edit that changes a Runner outcome must change the Fingerprint. Otherwise Stop can accept a Result for other code.

## Run

From the repository root, run:

```sh
node .claude/skills/verify-fingerprint-closure/check.mjs
node .claude/skills/verify-fingerprint-closure/check.mjs --full
node .claude/skills/verify-fingerprint-closure/check.mjs --mutants
node .claude/skills/verify-fingerprint-closure/check.mjs --anchors
ROWS='^(go-|cargo-)' node .claude/skills/verify-fingerprint-closure/check.mjs
```

The checker needs Node 22+, installed fixture dependencies and cached mutation tools. It runs offline.
The tool probes are shared with verify-run-history. Each missing prerequisite prints SKIPPED and its reason.
Read the skip count before using a run as evidence.
Set KEEP=1 to retain scratch directories and CLI reports. Otherwise the checker removes them after each run.
Redirect output to retain the row transcript.

## Method

Each run starts with a fresh project copy, build output and session cache.
The dependency rows use strong tests. Controls use weak tests and must report survivors. It resolves the Target with mutagate.mjs#resolveTargets and computes its input set with inputs.cjs#inputFiles.
First it runs the ordinary CLI command `run <test> --target <target> --sync --json`.
The original must return a scored Result. In another copy the checker blanks every eligible regular file outside the set, then repeats the command.
CLOSED means the checker blanked at least one file and the status, score and sorted survivor IDs matched. With zero eligible files, it still runs both copies and counts a match as NO FILE TO BLANK. OPEN triggers single-file replays to identify witnesses.
An unexpected difference, missing Result or surviving mutant exits 1. Inspect the Runner logs for unexpected differences and rerun the individual row.

## Baseline

Full and anchors measured for the PIT classpath repair from `eca617f`, with Node 22.17.1 and JDK 21.0.2. The default is covered by the full run. Input-selection mutants retain their prior outcomes at `99d8272`; input selection did not change and they were not rerun.

| Mode | Outcome on macOS | SKIPPED | Time |
| --- | --- | ---: | ---: |
| Default | 3 closed, 7 with no file to blank | 0 | 70.5 s at `6129b81` |
| Full | 4 closed, 12 with no file to blank | 0 | 196.0 s |
| Mutants | Prior result: 9 single-file witnesses across all 6 mutants | — | Not rerun |
| Anchors | 10 resolve | 0 | <1 s |

## Coverage since `eca617f`

The PIT launch classpath is excluded from test JVMs; input selection is unchanged. A new Maven/JUnit 4 control has a project class that collides with a tool dependency. It must score in the ordinary and restricted copies. It has no file to blank, so it checks the invocation but does not prove a new input rule. Effective project JVM arguments, including inherited/profile settings, remain outside this change.

## Diff-scope baseline

Measured at `5076f12` on macOS with Node 22.17.1 and JDK 21.0.2. The host also ran other checks. No row was skipped.

| Mode | Outcome on macOS | SKIPPED | Time |
| --- | --- | ---: | ---: |
| Default | 6 closed, 7 with no file to blank | 0 | 73.9 s |
| Full | 7 closed, 11 with no file to blank | 0 | 116.3 s |
| Mutants | 9 single-file witnesses and 2 private-input witnesses across 8 mutants | 0 | 62.7 s |
| Anchors | 12 resolve | 0 | <1 s |

This checkpoint covers stored comparison reuse and the current Session base inputs.

## Earlier Runner coverage at `38e4f6a`

That change affected only directory identity in the PIT write walk; input selection was unchanged. The Maven and Gradle multi-module controls match (2 rows with no file to blank, 0 skipped, 9.8 s). The baseline above reruns these controls, all input-selection mutants and the new private scope inputs.

| Row | File whose bytes changed the pre-fix outcome | Mutant required to open the row |
| --- | --- | --- |
| go-replace | rates/rates.go | M2 drops local Go module selection. |
| go-work | rates/rates.go | M2 drops module selection. M1 omits go.work itself. |
| go-work-replace | rates/rates.go | M2 drops the replacement declared in go.work. |
| cargo-path | rust/crates/rates/src/lib.rs | M3 drops Cargo path selection. |
| cargo-workspace-dep | rust/crates/rates/src/lib.rs | M3 also drops the workspace dependency inherited by the crate. |
| ts-workspace | packages/rates/index.ts | M4 drops dependency links. |
| ts-root-config | vitest.config.ts | M5 drops root Runner configs. |
| ts-tsconfig-extends | tsconfig.base.json and jest.config.cjs, each alone | M6 drops the relative base. |

Each dependency row originally scored 1.00. Blanking the listed file gave an error Result before the fix.
Each mutant changes the real input selector in a temporary copy. Its named row must identify the required single-file witness.
The mutation runs use the regular CLI for both copies.
Default controls use go-module and ts-vitest. Full mode adds java-maven, java-maven-tool-collision, java-gradle-multimodule, rust-workspace, python-uv and dotnet-xunit.

## Scope

- inputs.cjs#read:"fs.fstatSync(fd).isFile()" opens paths in nonblocking mode and reads regular files through the same descriptor. The checker blanks regular files only. FIFO behavior is covered in the repository base tests.
- JVM resolution uses languages.cjs#jvm:"targets: (file, read, want)" and kotlin-source.cjs#kotlinCode before project input selection. Both helpers contribute to the scoring digest. The Session base and its discovery reference select Registrations and inline test changes. In diff mode, the Fingerprint reads the base identity, provenance and disabled marker from the record without Git; target mode omits these inputs. `base.cjs` is a result-affecting helper.
- The Fingerprint hashes the selected files in mutagate.mjs#fingerprint. The source matrix checks omission of file contents. The `diff/*` rows use the real CLI and read the private Session base through mutagate.mjs#scoreDescriptor, then test mutagate.mjs#fingerprint and mutagate.mjs#loadResult. Changing only `base.head` to an equal-tree commit must invalidate the Result; changing `scoreScope` must also invalidate it. Committing unchanged bytes must retain the Fingerprint and the cached run.
- The collision control exercises runners.cjs#pit:"--includeLaunchClasspath". The Runner helper is in the Fingerprint, so the invocation change invalidates cached Results.
- The Go rows exercise runners.cjs#goRunner with gomutants. They cover compact workspace and module blocks and a workspace replacement with an escaped path. The Cargo rows exercise runners.cjs#cargoRunner with a path dependency inside the workspace.
- The TypeScript rows exercise runners.cjs#stryker with Vitest or Jest. The linked package resolves through node_modules to a source directory inside the repo.
- The checker keeps go.mod, Cargo.toml, package.json, pom.xml, pyproject.toml, build.gradle, build.gradle.kts, settings.gradle, settings.gradle.kts, *.csproj and *.fsproj, also when they are not inputs. It also keeps .mutagate, symlinks, installed dependencies and build directories. Blanking preserves directory entries.
- The selector includes unused Cargo workspace dependency paths and all supported root Jest, Vitest and Vite configs. An edit there can cause an extra run.

## Private scope inputs

Default and `--full` both run `diff/base-head`, `diff/score-scope` and `diff/commit-only`. These rows hold the Target and test bytes fixed while changing a private input or Git history. They require a fresh real PIT Result before the perturbation, and check both the Fingerprint and Result usability after it. The equal-tree base case keeps the selected lines equal, so a line-set digest alone cannot hide omission of `base.head`.

`--mutants` also patches the actual Fingerprint in a temporary ESM engine. M7 removes `head` from its base input; `diff/base-head` must open. M8 removes the scope policy and base inputs; `diff/score-scope` must open. A setup error does not count as a caught mutant. No production source file is modified by these private-input checks.

## Known gaps

- The matrix cannot detect the omission of a kept file, over-inclusion, edits outside the repo, or changes to environment variables and toolchains. go.work is not kept, so the matrix detects its omission (M1).
- Yarn PnP, arbitrary config imports, package-based tsconfig inheritance, other manifest syntax and unused workspace members are outside the matrix.
- Gradle type-safe project accessors and included builds, Maven parent relativePath and nested aggregators, and relative imports across project boundaries remain unverified.

When a Runner or input rule changes, run the affected rows, their mutants and the anchors.
Review the changes since SYNC. Add a row for each new dependency rule and keep the baseline, witnesses and anchor floor current.
