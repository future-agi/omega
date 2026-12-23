---
"@omega/cli": patch
---

Fixed: `omega chat` now reads `--backend=x` and `--model=x` as `--backend x` and `--model x`. Before, that form was accepted and ignored, so the chat could answer with another model than the one named. `--model echo`, and `--demo` outside the full screen, now always use the offline echo; before, a backend saved in the chat config answered instead and could cost money.
