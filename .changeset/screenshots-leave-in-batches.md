---
"@omega/core": patch
"@omega/computer-use-provider": patch
---

Changed: when a run's view of tool media is full and its route caches the conversation (Claude with prompt caching on, OpenAI Responses, any provider that declares `keepsTurnHints`), old screenshots leave in batches, down to half of `toolMediaBudget.maxParts`, instead of one before every request. The cached prompt is then lost once per batch and not on every call; with the default budget the model sees 9 to 16 screenshots instead of always 16. A `toolMediaBudget.evictToParts` you set still decides, and `evictToParts` equal to `maxParts` keeps one at a time. Other routes, and agents with `promptCaching: false`, are unchanged.
