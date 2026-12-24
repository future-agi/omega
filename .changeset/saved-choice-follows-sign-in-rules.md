---
"@omega/cli": patch
---

Fixed: `omega society run` without `--model` and `omega runs search --ai` now follow the sign-in rules of the managed settings (allowed providers, login methods, organization), as a start of `omega chat` does. Before, they followed only the rules about models. A refused run says why and ends with exit code 2.
