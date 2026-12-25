---
"@omega/cli": patch
---

Fixed: when a message in the full-screen chat names a file that is not sent to the model, all its words count as yours, also those behind the name. In long work, Omega repeats the whole request to the model, not only its beginning.
