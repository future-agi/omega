---
"@omega/cli": patch
"@omega/agent-harness": patch
"@omega/core": minor
---

Fixed: on a model service that takes no output limit, such as a ChatGPT sign-in, Omega's own checks and helpers could not run, because the limit Omega adds was refused. This was the case for `--contract-verifier on`, `--verify-tree deep`, the check before a write, the moderation judge and the memory fact writers. They now leave that limit out there. A limit your code passes to one of these checks is still sent, and such a service still refuses it.

When a contract check you asked for did not check the work, `omega chat` now says so and why. A chat that keeps reading messages says at launch that `--contract-verifier on` has no effect there.

Upgrade: with a ChatGPT sign-in, `--contract-verifier on` now makes up to 7 more model requests in a run that changed something, and `--verify-tree deep` up to 18, not counting the model's own repair after a failed check. Before, it made none and said nothing. New in `@omega/core`: `mayRefuseOutputCap(provider)` tells whether a request with an output limit could reach a service that refuses it.
