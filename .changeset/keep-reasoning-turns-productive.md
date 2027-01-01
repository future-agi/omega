---
"@omega/core": minor
---

Added: Give active reasoning streams a bounded extension with `thinkingGraceMs`. A silent connection still times out. Keyed Anthropic sessions keep their initial cache lifetime, and one-shot calls can restrict cache writes with `promptCacheMode`. Model response traces now report drops in prefix reuse. Explicit output limits can exceed the provider fallback, and incomplete tool calls stop after two recovery attempts.
