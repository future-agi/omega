---
"@omega/sdk": patch
---

Fixed: `headers` and `maxRetries` that you give to one call of `FleetClient.invoke` now go with every request of its wait, not only with the one that starts the run.
