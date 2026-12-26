---
"@omega/core": patch
---

Fixed: under a spend budget, a model whose output limit equals its context window (or nearly) was asked for so much output that no room was left for the question, and the provider refused the call. The output that a budget sets aside for one call is now at most a quarter of the model's window when you set no number. A `modelSettings.maxOutputTokens`, or a `baseMaxOutputTokens` of a `PidBudgetController`, is not held to that quarter: it is sent as you set it, up to the model's output limit and 8,192 at most, as before. A `reserveOutputTokens` in the budget is sent as it is.

Upgrade: nothing to do for a model with a window of 32,768 tokens or more. Under a spend budget, one call to a smaller model without a number of yours may now write at most a quarter of its window, for example 2,048 tokens of 8,192. When a small model has to write longer answers, set `modelSettings.maxOutputTokens`, or `reserveOutputTokens` in the budget for more than 8,192, and leave room for the question. `deriveOutputReserveTokens` holds its result to that quarter too.
