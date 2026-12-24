---
"@omega/cli": patch
---

Changed: `omega migrate apply` (and `/migrate` in the chat) copies your personal instructions from Claude Code, Codex, Gemini CLI, Cursor, Windsurf and OpenCode to `~/.omega/AGENTS.md`, which every chat reads as your own. They are no longer copied into the project folder, where git sees them. Text that you wrote in that file yourself stays.
