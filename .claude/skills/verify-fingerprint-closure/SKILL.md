---
name: verify-fingerprint-closure
description: Check mutagate Fingerprint inputs with real mutation tools after changing project selection, workspace resolution or a Runner.
---

# Verify Fingerprint closure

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
- JVM resolution uses languages.cjs#jvm:"targets: (file, read, want)" and kotlin-source.cjs#kotlinCode before project input selection. Both helpers contribute to the scoring digest. The Session base and its reference select Registrations and inline test changes. They are outside the scoring digest.
- The Fingerprint hashes the selected files in mutagate.mjs#fingerprint. The matrix checks omission of file contents.
- The collision control exercises runners.cjs#pit:"--includeLaunchClasspath". The Runner helper is in the Fingerprint, so the invocation change invalidates cached Results.
- The Go rows exercise runners.cjs#goRunner with gomutants. They cover compact workspace and module blocks and a workspace replacement with an escaped path. The Cargo rows exercise runners.cjs#cargoRunner with a path dependency inside the workspace.
- The TypeScript rows exercise runners.cjs#stryker with Vitest or Jest. The linked package resolves through node_modules to a source directory inside the repo.
- The checker keeps go.mod, Cargo.toml, package.json, pom.xml, pyproject.toml, build.gradle, build.gradle.kts, settings.gradle, settings.gradle.kts, *.csproj and *.fsproj, also when they are not inputs. It also keeps .mutagate, symlinks, installed dependencies and build directories. Blanking preserves directory entries.
- The selector includes unused Cargo workspace dependency paths and all supported root Jest, Vitest and Vite configs. An edit there can cause an extra run.

## Known gaps

- The matrix cannot detect the omission of a kept file, over-inclusion, edits outside the repo, or changes to environment variables and toolchains. go.work is not kept, so the matrix detects its omission (M1).
- Yarn PnP, arbitrary config imports, package-based tsconfig inheritance, other manifest syntax and unused workspace members are outside the matrix.
- Gradle type-safe project accessors and included builds, Maven parent relativePath and nested aggregators, and relative imports across project boundaries remain unverified.

When a Runner or input rule changes, run the affected rows, their mutants and the anchors.
Review the changes since SYNC. Add a row for each new dependency rule and keep the baseline, witnesses and anchor floor current.
