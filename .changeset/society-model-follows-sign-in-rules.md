---
"@omega/cli": patch
---

Fixed: `omega society run --model <vendor:model>` now follows the sign-in rules of the managed settings (allowed providers, login methods, organization), as it does without `--model`. Before, it followed only the rules about models.
