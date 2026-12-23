---
"@omega/agent-server": patch
"@omega/cli": patch
---

Fixed: when `omega serve` refuses its public origin, the message names the setting that holds it (`--public-origin`, `OMEGA_SERVE_PUBLIC_ORIGIN` or `OMEGA_DEPLOY_PUBLIC_ORIGIN`) and what to put there. An empty variable now counts as not set, so a platform that passes one without a value no longer stops the server.
