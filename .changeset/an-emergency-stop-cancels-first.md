---
"@omega/studio": patch
"@omega/cli": patch
---

Fixed: an emergency stop of `omega serve` or of a deployment cancels the runs at once, also one whose caller waits for the answer (a plain `POST /studio/v1/runs`). It had waited up to ten seconds for open requests before it did anything, and such a caller keeps its request open until the run ends, so the run went on and its next step could still begin after the stop. Now the stop is saved and the runs are cancelled first, and then it waits for the requests that are still open. It no longer waits behind an ordinary stop either. An ordinary stop still gives open requests ten seconds to finish.
