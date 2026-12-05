# ADR-0031: Runners keep no tool history
Status: accepted 2026-12-05
Concern: PIT, Stryker and gomutants kept a history for each Target. A run for a new Fingerprint used old kills again, so a test that asserts through a no-op helper passed. The JVM compile cache compared only the stat of each class directory, so PIT could mutate the classes of an older build.
Decision: A Runner keeps no state between runs that the Fingerprint does not cover. PIT and Stryker get no history arguments; gomutants gets `--cache=off`. The JVM compile cache uses its classes only when each class file has the bytes of its last compile.
Rationale: Equal bytes give the cached Result, so a history keyed by the Fingerprint is never read.
Consequences: Each run tests all mutants: on the Gradle fixtures, a run after a test edit takes 0.2 to 0.4 s more. The stamp of 10,000 class files of 4 KB takes 0.3 s, in the Worker only. No `pitest-history-plugin` download. Old `<data>/history` dirs stay. Cached Results run again one time.
Related: ADR-0029
