---
"@omega/cli": patch
---

Fixed: with `OMEGA_CHAT_ORGANISM_AUTO=1` or `/workflow organism`, `society` or `elastic`, a request such as "run the tests and tell me which failed" is no longer taken for a question about the progress, for which nothing may be started.
