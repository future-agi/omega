---
"@omega/cli": patch
---

Fixed: `omega chat --effort high "..."` no longer fails with a model that has no reasoning effort, such as `gpt-4o-mini` or `llama-3.3-70b-versatile`. The level is left out for it, and one line on stderr says so. The same holds for `OMEGA_REASONING_EFFORT`. What a script reads on stdout is unchanged.
