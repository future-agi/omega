---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a project's `"telemetry": false` setting in `.omega/chat.config.json` now also applies to Omega Studio, `omega serve` and the TypeScript SDK when they run in that project, also when `omega serve` or `omega dev` names it with `--project`. One off setting is enough, whatever the other settings files say, and a settings file that is there but cannot be read counts as off. A deployed container does not hold these files; set `OMEGA_TELEMETRY=0` there.
