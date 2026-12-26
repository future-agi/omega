---
"@omega/cli": patch
---

Fixed: Ctrl-C at a question of `omega account login` now says "Cancelled; nothing stored." and ends with exit code 130. Before, it printed "Prompt interrupted (SIGINT)." with exit code 2.
