# ADR-0007: `waive --apply` is refused in agent sessions
Status: accepted 2026-09-16, changed 2026-12-07
Concern: Waivers need human approval. The harness file-edit guards do not cover the CLI, so an agent could apply its own waiver.
Decision: `waive --apply` is refused when the session id came from a hook payload or a harness environment id, or when `COPILOT_CLI` is set (a Copilot agent shell can have no session id, ADR-0020). The refusal is a usage error, exit 2, and the usage text says `--apply` is human-only. `allowAgentWaivers: true` lifts it. An agent proposes with `waive <id> --reason <reason>`; a human applies.
Rationale: The session id shows whether an agent runs the command. Bare CLI use by a human keeps `--apply`.
Alternatives: Refuse `--apply` everywhere; humans lose the command. Trust the file-edit guards alone; the CLI bypasses them. Both rejected.
Consequences: A human in an agent's shell edits `.mutagate/waivers.json` or sets `allowAgentWaivers`.
Related: ADR-0008, ADR-0009, ADR-0020

D2 (2026-12-07, #124): PreToolUse guards the whole project and user config files that `configFor` reads, including the project path from `MUTAGATE_CONFIG`. A person sets the policy and edits it manually; the agent improves the tests. Claude asks for permission, and Codex, OpenCode, Pi and native Copilot deny the edit, as for Waivers (ADR-0022). The same path rules apply: real paths, case folding on macOS and Windows, and the patch whitespace rules of #96. Config protection applies even when `allowAgentWaivers` is true. Install and uninstall keep writing harness hook files and adapters; neither writes these policy files. Shell writes remain outside the guard. This adds no config key, Target lifecycle state or block round. A threshold override on one CLI run does not pass Stop under different config: its Fingerprint is Stale and Stop reruns it. A full session policy freeze is outside this decision.
