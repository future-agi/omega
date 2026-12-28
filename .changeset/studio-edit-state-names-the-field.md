---
"@omega/studio-ui": patch
---

Fixed: Edit state in Studio does not store the word `[redacted]` in place of a hidden value of a workflow's state. A copied value that still holds the mark is refused beside its field until the real value stands there. A value of another kind than a field's reducer takes is refused with the name of the field and the kind it needs, before anything is sent.
