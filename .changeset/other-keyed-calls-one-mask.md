---
"@omega/core": patch
---

Fixed: the errors of embedding, speech, image, audio and video calls show `[redacted]` where the server repeats a header value of the request, as those of the model providers do. An answer that is not valid JSON is no longer quoted in them.
