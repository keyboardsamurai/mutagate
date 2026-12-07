---
name: verify-run-history
description: Use when changing runner history, compiled output reuse, or Result reuse in mutagate. Compare real CLI runs after short edit histories against clean builds.
---

# Verify run history

Full integration verification measured at `f49ed7e`, on macOS with Node 22.17.1 and JDK 21.0.2. Coverage sync: `32e2933`; its covered code is identical to the measured revision. All 16 anchors resolve.

Full: 31 rows, 30 hold and the known Maven undo-keep-mtime gap is reproduced, 0 skipped (561.47 s). Mutants: 11 reproducible mismatches across 9 mutants, 0 skipped (139.34 s). The full run includes the default rows. The resolver changes since the prior sync select non-main JVM source roots and veto contradicted name matches; module boundaries and explicit choices retain their rules. They do not change Runner reuse or Fingerprint input selection. The language tests and the Kotlin shared-source diff interaction cover those choices.

For the same final input bytes and, in diff mode, the same Session base, a rerun must publish the same status, score and survivor IDs as a clean run.
A stale kill can pass a test after its assertion helper becomes a no-op. A stale class can report survivors in a deleted method.

## Run

From the repository root, use Node 22 or later.

```sh
node .claude/skills/verify-run-history/check.mjs
node .claude/skills/verify-run-history/check.mjs --full
node .claude/skills/verify-run-history/check.mjs --mutants
node .claude/skills/verify-run-history/check.mjs --anchors
ROWS='^go-module/' node .claude/skills/verify-run-history/check.mjs
ROWS='build output written during a run' node .claude/skills/verify-run-history/check.mjs --full
KEEP=1 ROWS='undo-keep-mtime' node .claude/skills/verify-run-history/check.mjs --full
```

Each row uses the fixture toolchain and the local mutagate jars and tools.
The TypeScript fixtures need their installed node_modules. The build tools need their dependencies cached locally.
The Gradle rows use the wrapper's cached distribution with offline resolution.
A missing toolchain prints SKIPPED and its reason. Check the skip count before using a run as evidence.
Exit 1 means an unexpected outcome, a stale mutant, a bad invocation or a broken anchor.

## Baseline

Full, mutants and anchors measured for the PIT classpath repair from `eca617f` on macOS with Node 22.17.1, JDK 21.0.2 and other checks running on the host. No row was skipped. The default is covered by the full run; its separate time below is the prior measurement at `6129b81`.

| Mode | Rows | Expected outcome | Measured time |
| --- | ---: | --- | ---: |
| Default | 5 | 5 hold | 42.6 s |
| Full | 22 | 21 hold, 1 known gap (20 hold, 1 skipped on a case-sensitive filesystem) | 315.3 s |
| Mutants | 11 | 11 reproducible mismatches across 9 mutants (M8 skipped on a case-sensitive filesystem) | 168.6 s |
| Anchors | 13 citations | All resolve | <1 s |

## Coverage since `eca617f`

The PIT launch classpath is excluded from test JVMs. The new Maven/JUnit 4 control declares `org.apache.commons.lang3.LongRange` with a method that the bundled library lacks. Its cold, reused and clean Results must match. The reused run must leave the compile-cache stamp unchanged. The integration fixture checks weak and strong tests; with `eca617f` it reports a Red baseline and CLI 3 although Maven passes. With the repair, its scores are 0 and 1. JVM arguments from the project remain outside this change.

## Diff-scope baseline

Measured at `5076f12` on macOS with Node 22.17.1 and JDK 21.0.2. The host also ran other checks. No row was skipped.

| Mode | Rows | Expected outcome | Measured time |
| --- | ---: | --- | ---: |
| Default | 8 | 8 hold | 89.8 s |
| Full | 30 | 29 hold, 1 known Maven timestamp gap | 366.4 s |
| Mutants | 11 | 11 reproducible mismatches across 9 mutants | 88.6 s |
| Anchors | 15 citations | All resolve | <1 s |

## Earlier Runner coverage at `38e4f6a`

That change affected only directory identity in the PIT write walk: BigInt stats keep large Windows inode IDs distinct, including link targets. The native and large-ID depth tests require the bound constant. The affected linked-directory and build-output-race rows hold (2 rows, 0 skipped, 20.3 s); M7 and M9 are caught (2 rows, 0 skipped, 14.0 s). The baseline above includes these controls and the new diff histories.

Each stage writes fixture inputs inside a scratch repository. The CLI runs `run <test> --sync --json`. The project JAR row selects the dependency with `--target`.
Each fresh comparison starts with clean build output and a separate data directory.
It receives the same final file edits and deletions. The comparison selects the exact Target from the CLI output.

| Row suffix | Fixtures | History |
| --- | --- | --- |
| helper, helper-pkg | Vitest, Jest, Maven, Gradle, Go, xUnit | Run with a checking helper. Replace its assertion with a no-op. |
| callee, callee-pkg | Vitest, Maven, Go | Change a threshold in a separate function. The same test now misses a boundary mutant. |
| build-undo | Maven, Gradle | Run, add a method, compile outside mutagate, restore the original source, rerun. |
| test-undo, edit-undo | Maven, xUnit | Run with a strong test, then a weak test, then the original strong test. |
| build-file | Maven | Add a local JAR dependency to the POM. Its marker disables the assertions and the clean score must drop. |
| project-jar | Gradle multi-module | Rebuild a dependency JAR with another method, equal size and equal mtime. Restore the source and rerun. |
| aliased-project-jar | Gradle multi-module | Load the rebuilt JAR through a directory alias outside the repo. Its contents determine whether the test runs its assertions. |
| case-aliased-project-jar | Gradle multi-module | Repeat aliased-project-jar with an alias to the repo path in other letter case. A case-sensitive filesystem gives SKIPPED. |
| build output written during a run | Gradle multi-module | Replace the JAR during validation. Require no false pass, then compare the quiet forced rerun with two clean builds. |
| linked-class, linked-directory | Maven | Run build-undo with the class file or its enclosing directory linked to the agent build output. |
| undo-keep-mtime | Maven | Repeat build-undo with the original source mtime. |
| tool-class | Maven/JUnit 4 | Run a class that collides with a tool dependency, invalidate the Result without changing input bytes, reuse the compiled classpath, then compare with a clean build. |

The default covers Vitest/helper, Maven/helper and build-undo, and both Go rows. Use `--full` for the other rows.
The JVM build-undo rows send the synchronous production-write hook on restore.
This invalidates the first Result even when its Fingerprint matches again.
The checker requires a new start time on every rerun. An error, pending Target or missing Result fails the row, except the specified infrastructure error after a repeated classpath race. The race row always requires two equal clean Results and a matching quiet rerun.

## Diff histories

Default mode adds three Maven histories: test-only work, then a production edit, commit and revert; production work already dirty at SessionStart, then commit and revert; and a Target absent from the base, then add, edit, commit and revert. Full mode adds the first history for Kotlin, Vitest, mutmut, gomutants, Stryker.NET and inline Rust.

Every checkpoint compares a reused CLI run with a clean build. The copies have equal source and test bytes and the exact same Session base record and Git objects. Compare selected and whole counters, score, status, reason, empty/fallback facts, selected IDs and outside IDs. A mismatch requires a second clean run; unequal clean runs fail as FLAKY. The commit checkpoint must reuse the previous run. Source edits must start a new one. Test-only and reverted existing Targets must be explicitly empty; a new file must stay wholly selected.

The rows reach mutagate.mjs#scoreDescriptor and scope.cjs#descriptor through the normal CLI, and test mutagate.mjs#loadResult reuse. The existing runner-history mutants remain controls for unsafe tool caches; Fingerprint omissions have their own mutants in `verify-fingerprint-closure`.

## Mutants

`--mutants` changes the actual runner in a temporary skill copy.
Each row must reproduce its expected mismatch against two independent clean runs.
A missing or duplicated edit marker fails with STALE MUTANT.

| Mutant | Change | Required witness |
| --- | --- | --- |
| M1 | Restore PIT history arguments and its pinned history plugin. | Maven/helper retains kills. |
| M2 | Enable Stryker incremental results. | Vitest/helper retains kills. |
| M3 | Replace gomutants' cache-off flag with its former per-Target cache. | Both Go package edits retain kills. |
| M4 | Stamp classpath directories by mtime and size. | Maven/build-undo reports extra-method survivors from the agent build. |
| M5 | Stamp project JARs by mtime and size. | Gradle/project-jar reports the removed method. The aliased JAR gives a false pass. |
| M6 | Ignore the build-file hash. | Maven/build-file keeps the old classpath and its kills. |
| M7 | Reuse two incomplete classpath stamps. | Maven/linked-directory reports survivors in the deleted method. |
| M8 | Resolve the JAR and repo paths with the realpath that keeps the given letter case. | Gradle/case-aliased-project-jar gives a false pass. |
| M9 | Remove the stamp check after PIT. | Gradle/build output written during a run gives a false pass. |

## Known gaps

**java-maven/undo-keep-mtime.** With the original mtime restored, Maven can accept the agent's stale class even when mutagate invokes the compiler again.
The history run reported five survivors in `extra`. Both clean runs reported only the five survivors in the original methods.
The checker accepts this gap only when the score, status and all other survivor IDs match.
Repair would require forcing recompilation in the agent's build directory or isolating the Maven build.

**Compiled bytes and stamp restored during PIT.** A build that changes bytes and restores them with the same write stamp is not detected. The stamp uses size, mtime, ctime and inode. The deterministic Runner tests cover restored bytes with a changed stamp. The stamp cannot see changes behind unreadable entries or beyond its walk limits.

## Scope

- Session base discovery selects a Registration. The marked Worker checks the mark before publication. These rows start a synchronous run for a named test and compare its Result.
- JVM resolution uses languages.cjs#jvm:"targets: (file, read, want)" and kotlin-source.cjs#kotlinCode to find top-level declarations. The Java rows keep the same Target across the edit and the clean build.
- JVM compile reuse lives in runners.cjs#pit:"cpStamp". The write stamp at runners.cjs#pit:"let runStamp" precedes validation; runners.cjs#pit:"runStamp !== classpathStamp" checks it after PIT. The file keys come from inputs.cjs#statKey. JavaScript and Go exercise runners.cjs#stryker and runners.cjs#goRunner.
- The collision control exercises runners.cjs#pit:"--includeLaunchClasspath". PIT and its test plugin keep their launcher classpath; project tests use the project classpath.
- The CLI reaches mutagate.mjs#runTarget and consults mutagate.mjs#loadResult before invoking a Runner.
- The C# Runner refreshes its persistent scratch copy at dotnet.cjs#scratch:"copyFileSync". Windows copy timestamps and MSBuild reuse need separate verification.
- Python copies its inputs in runners.cjs#python. Cargo runs its tool in a temporary workspace. Full mode includes a diff history for each.
- See Known gaps for Maven source mtime restoration and compiled bytes restored with their stamp.
- A byte stamp read failure forces a compile. The write stamp follows linked directories. An entry it cannot follow or read (including a link cycle or special file) counts by its own lstat key, or a constant if lstat fails too. The whole write stamp is constant when the walk exceeds 200,000 entries in all roots or 64 levels. Only unequal stamps discard an attempt. The deterministic Runner tests require one PIT call and a scored Result for each quiet case, and check both walk limits. Linked directories remain ineligible for compile reuse.
- The older history matrix excludes gremlins and Kotlin. The diff history rows also run Kotlin through PIT.
- The check assumes content-correct host tool caches. It covers sequential edits and one concurrent replacement of a project JAR.
- Files outside the Fingerprint input set belong to fingerprint-closure verification.

## Tell a real bug from a flaky tool

On a mismatch the checker repeats the clean run. If the clean Results disagree, FLAKY fails the row.
Two equal clean Results give BROKEN, subject to the known gaps above.
Rerun the exact row with `ROWS` and `KEEP=1`. The checker prints the scratch paths in history, clean, repeat order.
Inspect the run logs and mutation reports under each scratch cache. Compare the printed survivor IDs and the class files for a JVM build.
Without KEEP the checker removes its temporary copies. Redirect stdout and stderr to keep a transcript.

## When a change is intended

Run the affected rows, their mutants, and `--anchors`.
The anchor check prints runner changes since SYNC. Review those hunks and update the row or mutant that exercises the changed behavior.
Update SYNC, the baseline table and the anchor floor after verifying the new outcomes.
