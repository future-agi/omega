---
"@omega/core": minor
"@omega/agent-harness": minor
---

Added: `whenCheckFails` for the model check before a state-changing tool call (`createModelPreWriteAuthorizer`, and `preWriteVerify` of a harness profile). With `"refuse"`, a call that the check gives no verdict on is not made. The default stays `"allow"`: the call runs, and the trace now says that it ran unchecked. `stats()` counts these calls in `unchecked`, and no longer in `allowed` when the reply was empty or could not be read. The block limits (`maxBlocksPerCallSignature`, `maxBlocksPerRun`) stay as they are: once one is reached, later calls run without a check, also with `"refuse"`.
