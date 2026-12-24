---
"@omega/core": patch
---

Fixed: with an output cap you chose yourself (`baseMaxOutputTokens` on a `PidBudgetController`), a chain or router that mixes a provider that takes caps with one that refuses them, such as a ChatGPT login with an API key behind it, now answers whichever of them is asked. The cap is sent to each provider that takes one and left out only for the one that declares `honorsMaxOutputTokens: false`. A cap in `modelSettings.maxOutputTokens` is still refused there, and a spend budget still limits every call.
