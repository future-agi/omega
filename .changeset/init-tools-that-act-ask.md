---
"@omega/cli": patch
---

Changed: in a new project from `omega init`, the generated tools that act (`create_ticket`, `schedule_callback`, `code_interpreter`, `terminal_exec` and `terminal_write`) ask before each call. `omega run` cannot ask, so it refuses such a call, as it does for `approval_request`, and says so on stderr with the ways to run it. The same line comes for a tool of a trusted MCP server that is not marked read-only, with `--review` as the way.

Upgrade: projects that exist keep their files and run as before. In a new project, a script that needs one of these tools runs `omega run --review` and approves the call with `omega permissions approve`, or sets the tool's `annotations.approval.mode` to `never` in `omega.capabilities.json` (and in `tools.ts` for `pnpm start`). To have the same in an older project, set `readOnly` to `false` and `approval.mode` to `always` for these tools in both files.
