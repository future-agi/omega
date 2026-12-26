---
"@omega/agent-server": minor
"@omega/cli": patch
---

Fixed: `omega deploy` now keeps telemetry off in the container of a project whose `.omega/chat.config.json` has `"telemetry": false` or cannot be read. It sends `OMEGA_TELEMETRY=0` and says so in one line. To turn telemetry on in the deployment, give `--env OMEGA_TELEMETRY=1` with the deploy; on a control plane, with every deploy. With `--local-docker`, a value set with `omega deploy env set` is kept too. `deployLocalDocker` takes `settingDefaults`: settings for the names that nothing else gives.
