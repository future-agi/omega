---
"@omega/cli": patch
---

Fixed: a chat that opens on a provider whose key variable you declined, after `/cd` or because you used it last in this folder, no longer goes back to that provider by itself. Before, that happened when the provider you had chosen since then failed, or with `/model auto`. `/model` and `--backend` still use it.
