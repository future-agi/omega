---
"@omega/gateway": minor
---

Fixed: with a `replayGuard`, the webhook registry runs a delivery that it had not accepted when the platform sends it again. The guard kept every delivery, also one answered 503 (`overloaded` or `running`), so the next try got 200 `duplicate` and the message was lost. A delivery now stays recorded only when it was accepted: a 4xx or 5xx answer, or a check that throws, removes it.

`WebhookReplayGuard` has a new optional method for this, `forget`. `createMemoryReplayGuard` has it.

Upgrade: nothing to change. Add `forget` to a guard of your own, or it refuses such a retry as before.
