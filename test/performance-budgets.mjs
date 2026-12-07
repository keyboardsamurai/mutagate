// Shared by the nightly measurement and the release check. Artifacts cannot set policy.
export const HOOK_BUDGETS=Object.freeze({
 installed:80,'large_tree.SessionStart':300,'large_tree.PreToolUse':80,
 'large_tree.test_PostToolUse':300,'large_tree.PostToolUse':80,'large_tree.inherited_PostToolUse':80,
 claude_test_edit:80,copilot_drain:80,copilot_test_edit:80,'large_tree.copilot_PostToolUse':80,
 'large_tree.rust_PostToolUse':300,'large_tree.rust_test_PostToolUse':300
});
export const RUNNER_BUDGETS=Object.freeze({cold_ms:112500,warm_ms:37500,report_ms:62.5});
