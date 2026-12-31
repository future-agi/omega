---
"@omega/studio-protocol": minor
"@omega/studio": minor
"@omega/agent-server": minor
---

Added: `GET /studio/v1/verdicts/{verdictId}` answers why a candidate's run was promoted or rejected against a baseline's run: both run ids, both scores, the bar, the decision and its reason. It is authorized as `runs:read`, and a caller who may not read both runs gets the same 404 as for an unknown id. `recordStudioVerdict` from `@omega/studio` stores the comparison of a promotion decision with a `candidateVerdict`; the candidate's run record then names the decision as `promotionDecisionId`. Deleting either run deletes the verdict.

Verdicts are not yet stored with `--run-store-url`: the route answers 404 there.
