---
"@omega/cli": patch
---

Fixed: `/workflows help` no longer tells you to leave the chat after you repair a saved workflow. The next `/<name>` reads the file again; only a workflow the chat did not know at its start needs a restart.
