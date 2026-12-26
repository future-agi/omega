---
"@omega/core": minor
---

Fixed: `OMEGA_OFFLINE=1` and the telemetry part of managed settings now also apply to Omega Studio, `omega serve` and the TypeScript SDK, and `OMEGA_OFFLINE=1` to the Python client and the VS Code extension. These two now also obey a project's `"telemetry": false` setting, and a settings file that is there but cannot be read counts as off for them too. The telemetry status has two new `source` values, `env:OMEGA_OFFLINE` and `managed`.
