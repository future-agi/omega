---
"@omega/cli": patch
---

Changed: the usage data of a sign-in that did not work can also hold the reason, one of seven fixed words: cancelled, port in use, browser not opened, code expired, refused by the provider, network, or store not writable. The text of the error is never sent. `omega telemetry off` and the other switches apply as before.
