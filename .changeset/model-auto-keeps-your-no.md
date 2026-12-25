---
"@omega/cli": patch
---

Fixed: `--model auto` and `/model auto` no longer pick a provider whose key you declined. A custom provider whose settings name that variable, as its key or in a header, is left out too. Omega takes the next provider that you saved or whose key variable is set. When there is no other, nothing is sent: the full screen opens on connecting a model, `--no-tui` keeps your message and leads into setup, and a prompt argument, `--json` or a pipe says so. `--backend <provider>`, and a chat that opened on that provider, still use the key you declined. Nothing changes when you declined no key, in CI, or for a run without a terminal.
