---
"@omega/studio-ui": patch
---

Changed: When a model provider refuses a request, Omega Studio's failure card says the sentence in its answer; it showed the raw JSON. It also names the cause and what to do when trying again cannot help: no credit left, more text than the model takes, a model that the provider does not know, a provider that has too much to do. A refused Anthropic key offers **Add a model** too. **Show what it was given** under a failed tool shows the arguments of its call; it showed the record of the step before. **Run this turn again** in a turn's menu says that every step runs for real, so that what it books, sends or pays happens again.
