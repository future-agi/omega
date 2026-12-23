---
"@omega/cli": patch
---

Fixed: `omega chat` ends quietly when its terminal closes, for example when the window is closed or an ssh or tmux session ends. It could end with a Node stack trace (`write EIO` or `setRawMode EIO`) and exit code 1. Any other command that is still writing to a terminal at that moment ends the same way.
