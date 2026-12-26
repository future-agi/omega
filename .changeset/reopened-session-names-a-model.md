---
"@omega/cli": patch
---

Changed: when a provider refuses Omega's default model in `omega chat -p`, the command that opens the session again names another model of the same provider, in the text and in the `--json` record, so the session goes on there. After a model that was the default earlier, it names the default of today.
