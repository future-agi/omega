---
"@omega/cli": patch
---

Added: `omega doctor --online` now also checks the providers that you added yourself. It asks each one for its list of models, which costs nothing, with its key and only at its own address, and writes one line to standard error: that it answers, that it refused the key and where to correct it, that it cannot be reached, or why it was not checked. Standard output and the exit code stay as they were.
