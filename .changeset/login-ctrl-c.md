---
"@omega/cli": patch
---

Fixed: pressing Ctrl-C in `omega login` at the list of choices, or in `omega login claude` at the key, now says "Cancelled; nothing stored." and ends with exit code 130, as `omega login openai` already did. Before, it printed "Prompt interrupted (SIGINT)." with exit code 1 and was counted as a crash.
