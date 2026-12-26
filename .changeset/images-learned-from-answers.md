---
"@omega/core": patch
"@omega/cli": patch
---

Changed: for models whose maker publishes no count for images, Omega estimates and corrects itself with the first answer. Under a cost or token limit, an image on such a model (Grok, Kimi, Llama, Amazon Nova, an Azure deployment) counts as the dearest model known until the provider has answered once, and then as the most it can have cost in the answers so far. A name behind which several models answer, such as a router's, keeps the dearest count. On every model, when an answer shows that an image cost more than Omega counted, the next requests count what the answers show, never less than before. The first image that costs more is paid before Omega can know it: behind a router that changes to a dearer model, or on a model whose rule Omega has wrong, a chat can go a little over its limit. This matters in code with prices of its own or with a token limit: `omega chat --max-budget-usd` does not start on a model without a known price.
