---
"@omega/cli": patch
---

Fixed: when an answer reached the length limit of the model and Omega went on after it, that answer stays on the screen, but the model did not get it with your next message, so a question about "the list above" went nowhere. Now the model gets it too, marked as cut; of a very long one the first and the last part. This holds in the full-screen chat, in the line chat and on the page of `omega web`.
