---
"@omega/memory": minor
"@omega/core": minor
"@omega/studio-protocol": minor
---

Added: a `PromotionDecision` can carry a `candidateVerdict`: the candidate's `score`, its `bar`, the `baseline`, the `delta`, whether it `won`, and a `summary` in words. The release promotion gates fill it from the release's optimizer result; a result that lacks `minScore`, `minImprovement`, or the score of the candidate or the baseline gets no verdict. `promoteOptimizerWinnerToRelease` takes a `promotionGate` and returns the `promotionDecisionId` the gate minted; without a gate it returns the caller's own `metadata.promotionDecisionId`, if there is one, which is not proof that a gate decided anything. A run record (`omega.run-record/v1`) has an optional `promotionDecisionId` for a caller to fill in; Omega does not set or check it.

The `omega login` and `omega auth` pages now say which credentials go to `~/.omega/connect.json` and which to `~/.omega/auth.json`, how to remove both copies of a key, and which sign-ins need your own OAuth client ID.

Upgrade: nothing to change. The new fields are optional and saved decisions, releases and run records still load. A release created from an optimizer result now holds the verdict in its evidence, so its fingerprint and id differ from those of a release created from the same input before this version.
