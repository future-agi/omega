---
"@omega/cli": patch
---

Fixed: `omega worker --provider <kind> --model <id>` on a run store now also serves queued runs whose agent spec names that model, as `--provider-id <id>` does (a `--server` worker already did), and a run that fails because no provider serves its model prints a hint with the flags that give it one. On a terminal, `omega serve`'s Ready block no longer says the token was not printed when the start banner's signed-in Studio link already carries it.
