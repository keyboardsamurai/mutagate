---
name: mutagate
description: Use mutation testing for test quality, inspect surviving mutants after writing tests, and check mutation scores before finishing tests.
---

# mutagate

Paths below are relative to this skill directory. Run commands with the project as the working directory, or pass `--repo <project>`.

If hooks are not installed (no `mutagate ... active` line at session start) or that line says to rerun install, ask the user, then run `scripts/mutagate install --agent <harness>` for the harness you run in, with `--scope user` when that line names it.

After writing or changing a test file:

1. With hooks installed (a `mutagate ... active` line at session start), edits already register targets and start mutation runs in the background (in a Git repo, a test written by a shell command registers when you stop or run `check`); skip to step 2. Without hooks, run `scripts/mutagate run <test-file>` to schedule a scoped mutation run.
2. Read the result with `scripts/mutagate check --wait 120`. It reuses finished background results, waits for running ones, and runs anything still stale, so don't start another run with `run --sync`. If it names a longer `--wait`, run exactly that command. `unscored: no mutants to test` means the target has nothing to mutate; nothing more is needed for it. In diff mode, `unscored: no mutants on lines changed since the Session base commit` also has no obligation; it is not a scored pass.
3. Improve assertions and edge cases for the in-scope surviving mutants; never weaken or delete production code to kill them. Read [the survivor playbook](references/survivor-playbook.md) for mutation-specific examples.
4. Run `scripts/mutagate check --wait 120` again after changing the tests (without hooks, repeat step 1 first).

Before reporting the task complete, run `scripts/mutagate check`. A nonzero exit means quality is below threshold, results are pending, tests are red or do not compile, or infrastructure needs attention; report the actual state rather than claiming a passing score.

A person sets mutagate policy by editing the project or user config manually. Improve the tests to clear a block; leave `scoreScope`, threshold, mode, budgets, languages, exclusions and Waiver permissions to the person. The file-edit hook asks the person in Claude Code and denies config edits in the other harnesses. In diff mode, outside-scope Survivors are information; the whole-Target figures do not set the session obligation.

If `check` prints `unknown config key: <key> in <file>`, report the key and the file to the user; do not edit the config file.

If target resolution is ambiguous, select a listed target with `scripts/mutagate run <test-file> --target <target>`. The choice lasts for this session.

Rust is experimental and works only when the project config names `rust` in `languages`. A Rust file with inline tests (`#[cfg(test)]` or `#[test]`) is its own test file: a write to its test code registers it, and `scripts/mutagate run src/<file>.rs` registers it by hand.

For equivalent mutants, use `scripts/mutagate waive <id> --reason "<reason>"` to propose a waiver. Never edit the waiver file or pass `--apply`; a human owns approval.

Run `scripts/mutagate status` to list survivors with the ids `waive` takes. Use `status --json` only for full results and filtered Kotlin mutants, and `scripts/mutagate doctor` to diagnose setup problems.

With hooks installed, the CLI joins the hook session automatically. Without hooks, these commands are advisory, and `MUTAGATE_SESSION` shares one session across shells. `<command> --help` prints its usage.
