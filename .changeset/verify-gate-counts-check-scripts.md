---
"@omega/cli": patch
---

Fixed: in a one-shot `omega chat`, a `check:*` script of a package and `pnpm --filter <package> test` count as checks for the verify gate. The answer keeps the summary that the model wrote before the reminder, with what came after it; it used to keep only the last message, often just a test result.
