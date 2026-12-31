---
"@omega/core": patch
---

Fixed: the note a long run adds after it archives old tool results stays where it was shown. On a route that does not keep turn hints, such as a fallback from Claude to a Chat Completions provider, one request carried it and the next did not, which changed Claude's system prompt twice and lost the whole cached prompt a second time.
