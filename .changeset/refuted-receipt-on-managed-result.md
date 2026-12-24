---
"@omega/core": patch
---

Fixed: `ManagedTaskResult.adversarialVerification` now shows the `refuted` receipt of an answer that was delivered although a check rejected it, also when you pass in the verifier yourself. Before, the field was missing then, as if no check had run.

Upgrade: code that reads this field of `@omega/core` can now meet `status: "refuted"`. Show its `claim` beside the answer, and do not count the answer as verified.
