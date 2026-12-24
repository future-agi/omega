---
"@omega/cli": patch
---

Fixed: when a provider from `models.json` is not found because the file has a mistake, Omega names the file and the mistake. This covers `omega chat --backend`, `/model`, `omega run`, `omega models list --provider` and `omega models add --provider`. `omega doctor` shows the mistake too.
