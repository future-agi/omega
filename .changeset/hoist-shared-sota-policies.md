---
"@omega/core": minor
"@omega/cli": patch
---

Added: Export shared headless policy subpaths `@omega/core/effort-policy` (effort calibration, high-effort engineering defaults with explicit max-effort cost/timeout warnings, and per-turn routing), `@omega/core/prompt-discipline` (sticky prompt-cache options, auto-compaction thresholds, and turn tool-call budgets), and `@omega/core/society-coordination` (O(1) society findings board, confined execution verifier, and hardened read-only MCP admission blocking mutating `sql` and `submit` verbs). `@omega/cli` re-exports these subpaths for backward compatibility.
