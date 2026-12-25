---
"@omega/cli": patch
---

Added: `omega chat "question"` with no model connected now names a running Ollama or LM Studio, the model that will answer (the one `OMEGA_OLLAMA_MODEL` or `OMEGA_LMSTUDIO_MODEL` names, when set) and the command that uses it, and at a terminal asks whether to send the message there. Scripts, `--json` and CI runs are never asked and still exit with code 1. A server that your organization's settings do not permit is not named.
