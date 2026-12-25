---
"@omega/cli": patch
---

Fixed: a PDF that you attach in a chat goes to Claude and GPT models also when Omega has not fetched its model list yet. It was refused then, as if the model could not read it.
