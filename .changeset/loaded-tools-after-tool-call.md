---
"@omega/cli": patch
---

Fixed: when the chat loads a tool on demand, that tool's instructions are now sent at the end of the tool result or message before them. On Chat Completions routes they were a system message right after a tool's result, which some servers refuse ("Unexpected role 'system' after role 'tool'"), and the turn ended there.
