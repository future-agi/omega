---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: in the full screen with `--backend gateway`, `--max-retries 2` or more no longer gives a message fewer tries than no number at all. When a request brought nothing in time and the next answer was cut before any of it came, the chat stopped after two requests, although the number allowed a third.

Upgrade: nothing to change.
