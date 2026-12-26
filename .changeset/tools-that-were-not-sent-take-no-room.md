---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: with a model that reads little at once, such as one on a local server with a window of 32,000 tokens, `omega chat` forgot the steps of a long turn much too early. It counted all of its tools as part of every request, also those it does not send. After a few steps the model saw only the newest result and could do a step twice, and a long turn could end with "This chat is longer than the model can read at once". Now the tools count as what the provider says they took.
