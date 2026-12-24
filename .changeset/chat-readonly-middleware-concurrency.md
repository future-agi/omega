---
"@omega/core": minor
"@omega/cli": patch
---

Added: `RuntimeMiddleware.editsArguments` lets a middleware declare that its `beforeTool` and `wrapToolCall` hooks leave a call alone, so with `approvalRequired` set, read-only calls can run together again. `omega chat` runs calls to some of its own read-only tools together when the workspace has no hooks on tool calls (`PreToolUse`, `PostToolUse`, `PostToolUseFailure`): `grep`, `recall`, `tool_search`, `search_connectors`, `shell_output`, the tools that show background tasks and task trees, the status tools (except `framework_status`, `memory_status`, `organism_status` and `tooling_status`) and, when the call needs no approval, `web_search`, `video_transcript` and `wide_research`. These still run alone, in order: `file_read`, `file_list`, `view_image`, `extract_pdf`, `extract_spreadsheet`, `find_files`, `file_search`, `workspace_search`, the four status tools named above, the tools that fetch a web page and every tool that changes something. The calls to an MCP server's tools still run one after another, in order, also when the server is trusted.

Upgrade: nothing to change. In `omega chat`, `file_read` still runs alone, so several files are read one after another. A middleware that does not set `editsArguments` keeps every call running alone, in order, as before. When calls run together, one that a hook edits after declaring it would not is refused.
