---
"@omega/cli": patch
---

Fixed: `omega society run` without `--model` and `omega runs search --ai` follow the sign-in rules of the managed settings (allowed providers, login methods, organization), as `omega chat` does. A refused run says why and ends with exit code 2.
