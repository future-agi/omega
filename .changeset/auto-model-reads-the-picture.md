---
"@omega/cli": patch
---

Fixed: with `--model auto`, a picture goes to a model that reads pictures. `omega chat --image` in a line chat and with `-p` chose the model by the words of the question only, so with Groq, DeepSeek, NVIDIA, Cerebras or Perplexity the chat could choose a model that takes no picture and then stop with "does not support required modalities: image". The full screen could do the same. The provider stays the one that the words choose, and the model changes only where it reads no pictures. It is one that costs no more, or else the cheapest that reads pictures: at Groq, Cerebras and Perplexity those cost more. The line `auto model:` names it and says why. When the provider has no such model, the chat stops as before.
