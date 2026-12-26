---
"@omega/studio": patch
---

Fixed: after you forget a key in Studio, the project's own key counts again when it is named in `env` of `omega.studio.json`. After a pasted key was forgotten, Studio left that variable empty, so every run said "No API key for openai" from the next file save on, until `omega dev` was started again.
