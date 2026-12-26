---
"@omega/cli": patch
---

Fixed: `/fast on` with a Claude model that has no fast tier at Anthropic, such as `claude-opus-5-6`, now also says which models have one. It still lowers the reasoning effort to low, and says so. When you then turn on the fast tier of such a model, the reasoning effort you had comes back.
