---
"@omega/memory": patch
"@omega/cli": patch
---

Fixed: a long message without spaces or punctuation, such as a pasted token or some Chinese or Thai text, or a very long text with many names or quotations, no longer stops `omega chat` and `omega web` for seconds or minutes when the session already has a memory. Which memories Omega uses for an answer does not change.
