---
"@omega/cli": patch
---

Fixed: when an answer to `omega chat --output-schema` is not valid JSON, the error message no longer quotes the beginning of a saved value that stands there. It quotes the answer with saved values hidden, as the rest of the output does.
