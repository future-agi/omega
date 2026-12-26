---
"@omega/core": patch
---

Fixed: a `RuntimeContextManager` counted its fresh starts over all runs of an app. After three of them a later run that repeated a step was ended at once, without a fresh start of its own. Each run has its own `maxFreshStarts` now; `freshStartsUsed` gives the count of the run that was reviewed last.
