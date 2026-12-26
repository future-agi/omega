---
"@omega/core": patch
"@omega/cli": patch
---

Changed: a cost or token limit counts an image by its size in pixels, as the model counts it, on every provider. A 1280x800 screenshot is 1,334 tokens on Claude, 1,200 on GPT-6 Astra, at most 2,460 on the other GPT-6 models and at most 2,240 on Gemini 3 and 4. The budget of a team and the size at which a chat is shortened use the size in pixels too. A model with no known rule counts as the dearest model known, and so does an Azure deployment, whose name does not say which model answers. For models whose maker publishes no count, Omega estimates; with each answer, the number the provider reports replaces what Omega counted for that call.
