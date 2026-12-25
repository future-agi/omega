---
"@omega/cli": patch
---

Fixed: when the managed settings require an organization, `--org` now counts for the whole chat, as `OMEGA_ORG_ID` does. Before, `--model auto` kept the start model for every message, also for a short question that a smaller model could answer.
