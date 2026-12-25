---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: in `omega chat`, a helper with a good opinion or summary was often reported as failed, because the lead was told that the quoted text of a `successCriterion` is looked for in the helper's tool results. Without a `workerCriterionVerifier` it is looked for in the helper's own answer. `delegate_to_society` now says so, and says to quote the headings of such an answer, for example exactly "Pros" and "Cons". The check itself is the same: an answer without the quoted text still does not meet its criterion.

Upgrade: nothing to change. With a `workerCriterionVerifier` the wording is the same as before.
