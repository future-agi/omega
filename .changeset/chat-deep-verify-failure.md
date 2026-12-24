---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: a one-shot `omega chat --verify-tree deep "<task>"` (or `--contract-verifier on`) whose work still fails its check after the repair rounds now says on stderr what failed. It used to print only the model's claim of success. The answer, the exit code 0 and the event stream stay as they were, and the `--json` turn record carries the result as `contractVerification`. The last repair is checked too, once, which adds at most 9 model calls. `--max-retries 0`, and deep verification that was only saved with `/verify deep`, leave that last check out.

Upgrade: with the `contractVerifier` run option of `@omega/core`, a run whose last repair called tools gets one more check, which can add verifier model calls but never another repair round. `checkLastRepair: false` leaves it out. `RunOutput.metadata.contractVerification` reports the last verdict and, for a failure, the counterexamples.
