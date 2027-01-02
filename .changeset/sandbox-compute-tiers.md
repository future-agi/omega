---
"@omega/cli": minor
"@omega/sandbox-hosted-provider": minor
---

Changed: Hosted sandbox metering defaults to Standard. For 2 vCPU and 4 GiB, an active hour costs $0.0072 on Standard or $0.0170 on Performance / Dedicated. Paused compute remains free. `omega subscribe` and `/subscribe` show both rates.

Upgrade: Omit `SandboxMeteringProfile.tier` for Standard or set it to `"performance"` or `"dedicated"` for Performance pricing. Read the current rates from `SEALED_SANDBOX_PRICING` instead of relying on previous literal values.
