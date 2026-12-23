---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when the model that checks a finished answer cannot do its check, the answer is no longer treated as wrong. This holds when its call fails, when its budget is used up, and when its reply holds no verdict. Before, a reply without a verdict was counted as a rejection, and a failed call sent the agent back for another round. That round cost time and tokens, and when the budget was used up, the finished answer was lost. Now the answer comes at once, marked as not verified. In `omega chat` the line under it says "Not verified: the independent check could not run (its model call failed or gave no verdict)". A verdict written in bold, in quotes or as JSON is now read as the verdict it is, but a reply that also names a flaw is not accepted because of it. The files of a repair are no longer rolled back when the check of that repair could not be done.

Upgrade: nothing to change to get this. It holds for `createModelAdversarialVerifier` and for every verifier that returns `verificationUnavailable: "verifier_judgement"`, under `exhaustion: "deliver_refuted"`, the default. The receipt says `abstained` with `retries: 0`, where it said `refuted` or `abstained` after one or more rounds before. A run with `exhaustion: "fail_closed"` still spends its repair rounds and fails, as before.
