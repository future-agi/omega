---
"@omega/cli": patch
---

Fixed: several lines pasted at the `omega code-worker repl` prompt are now one task that keeps its line breaks. Before, each line ran as a task of its own, or only the first line ran with `--forge-governed`. Piped input is still one task per line.
