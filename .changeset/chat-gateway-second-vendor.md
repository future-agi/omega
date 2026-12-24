---
"@omega/cli": patch
---

Fixed: in the full screen, `omega chat --backend gateway --max-retries 3` could give up after two requests when an answer broke off while the model was thinking and the next request was refused with a 429 or 503. Omega took the whole number for used up. Now only the requests that were really sent count, and the chat asks the other vendor you are signed in to, or the gateway again.
