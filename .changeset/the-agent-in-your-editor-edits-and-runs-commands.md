---
"@omega/cli": minor
---

Added: the agent in your editor can now change files and run commands. With `omega acp` (Zed, JetBrains, Neovim, Emacs) and with
the VS Code and Cursor extension it edits, writes and deletes files in the open folder, runs shell commands there and shows
its plan. Before that it asks in the editor, with the diff or the whole command. The mode picker decides what is asked: Ask
and Plan change nothing, Agent asks about each change, Auto-edit writes files without asking, Full access asks only about a
command that deletes with `rm`. The company's managed settings hold there too.
