---
"@omega/core": minor
"@omega/agent-harness": minor
---

Added: `whenCheckFails` for the model check before a state-changing tool call (`createModelPreWriteAuthorizer`, and `preWriteVerify` of a harness profile). With `"refuse"`, a call that the check gives no verdict on is not made, and calls past the block limits (`maxBlocksPerCallSignature`, `maxBlocksPerRun`) are still checked. The default stays `"allow"`: in both cases the call runs, and the trace now says when a call ran because the check gave no verdict. `stats()` counts these calls in `unchecked`, and no longer in `allowed` when the reply was empty or could not be read.
