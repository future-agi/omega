---
"@omega/cli": patch
---

Fixed: `/import claude memory` finds the memory that Claude Code keeps for a project whose path has a dot, an underscore, a space or another special character. Before, `/import claude` said that there was none. It also finds it from a subfolder or a git worktree of the project, where the project's memory now comes before one of the subfolder, and in the folder that `CLAUDE_CONFIG_DIR` names.
