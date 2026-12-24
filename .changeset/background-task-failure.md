---
"@omega/cli": patch
---

Fixed: the chat says when a background task has failed, with the reason and how to run it again. This includes an attempt of a best-of task that you started again by itself. It showed only in the tray for a few seconds and in `/tasks`. In line mode the line goes to stderr, and `--json` output stays as it was. Background tasks now also follow `--retry-window`, as a turn does.
