---
"@omega/core": patch
---

Fixed: the error of every model provider shows `[redacted]` where the server repeats a header value of the request, also for an error inside a stream. When a model's answer is not valid JSON, the error says where the answer stops being valid and names words such as `overloaded` in it, but no longer quotes it.
