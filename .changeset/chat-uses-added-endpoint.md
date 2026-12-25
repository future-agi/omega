---
"@omega/cli": patch
---

Fixed: after `omega provider add --openai-compatible <address>`, plain `omega chat`, `omega chat "question"` and `--json` answer with that endpoint. They said "No model is connected" (or ran the offline echo) until the endpoint was named with `--backend`. One line says which endpoint and model answer, on stderr for a script. A provider you signed in to, one whose key you saved, and a key you said yes to still come first, and an endpoint from a project's own `.omega/models.json` is still used only when you name it. So is one with the name of a provider Omega knows. With several endpoints, it is the one you used last, else the first in `~/.omega/models.json`. An endpoint that your organization's settings do not permit is passed over.

Upgrade: nothing to do. A script that sends its lines through a pipe stays on the offline echo until it names the endpoint with `--backend`, and stderr says so. To start a chat without a model although an endpoint is added, use `omega chat --backend echo`.
