---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on Windows, a command line with `&&`, `|`, `;` or a redirect given to `terminal_exec` or behind `!` now runs in the bash of Git, as with the `shell` tool. Before, the signs went to the first program as words. Esc now finds the programs that a stopped command had started, ends them, and says how many they were.
