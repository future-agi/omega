---
"@omega/cli": patch
---

Fixed: when a chat tried another provider after a failure and went back to its own, a new key saved for its provider was not used until a restart, and a new key of the other provider was taken for a change of its own. The check before each question now asks for the provider in use again.
