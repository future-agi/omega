---
"@omega/cli": patch
---

Fixed: when `auth.allowedProviders` in the managed settings names `future-agi` or `gateway` and only `AGENTCC_API_KEY` is set, `omega chat --model openai/<model>` starts, as in 1.9.0. That key answers there for a provider that has no key of its own, and the request goes to Future AGI, which the list permits.
