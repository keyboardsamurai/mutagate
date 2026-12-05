# ADR-0031: Runners keep no tool history
Status: accepted 2026-12-05
Concern: PIT, Stryker and gomutants kept a history for each Target. A run for a new Fingerprint used old kills again. A test that asserted through a no-op helper could pass. The JVM compile cache also reused classes from an older build when a directory kept its stat.
Decision: PIT and Stryker get no history arguments. gomutants gets `--cache=off`. The JVM compile cache checks the bytes of project JARs and files in classpath directories, including linked files. The resolved JAR path determines whether the JAR is in the repo. Only a compile writes the stamp. It checks external JARs by path, size and mtime. A directory link or incomplete read prevents compile reuse.
Rationale: Equal input bytes give the cached Result. A history keyed by the Fingerprint would never be read.
Consequences: Each run tests all mutants. On the Gradle fixtures, a run after a test edit takes 0.2 to 0.4 s more. The Worker reads compiled output. If a stamp is incomplete, the Worker invokes the build tool and runs PIT without saving the incomplete stamp. A build that changes output after validation can change the Result of the current run. Maven can still accept stale classes when source timestamps are restored. No `pitest-history-plugin` download. Old `<data>/history` dirs stay. Cached Results run again one time.
Related: ADR-0029
