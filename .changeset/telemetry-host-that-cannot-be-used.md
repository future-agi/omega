---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: a PostHog host that was set in `OMEGA_POSTHOG_HOST` but cannot be used now turns telemetry off on every Omega surface. In the CLI, Omega Studio, `omega serve` and the TypeScript SDK, so does one in `telemetry.posthogHost` of managed settings. Before, all of them except the CLI sent the events to the default host instead. A host must be a full `http://` or `https://` address without a user name or password. `omega telemetry status` and the telemetry switch in Omega Studio give the reason, and the telemetry status has a new `source` value, `host`. In the CLI, a `telemetry` switch of the wrong kind in managed settings, such as `"enabled": "false"`, now also counts as off. A pipe in place of a telemetry settings file counts as off too.
