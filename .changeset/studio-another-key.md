---
"@omega/studio": patch
---

Fixed: when a provider turns down an API key, for example because it expired, Studio offers **Add a model** on the failed step in Graph and under the failed reply in Chat. Give another key there and the same step or message runs again. Chat had no such button, and the failed step had it for some providers only. For Anthropic and OpenRouter, for example, the key could only be changed by starting `omega dev` again. The failed step of the Support sample offers it now too when there is no key.
