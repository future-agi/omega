---
"@omega/cli": patch
---

Fixed: a chat on Ollama or LM Studio says at the start when it cannot answer yet, and not only after the first message: that the server is not running and how to start it, that it has no model and which command loads one that fits this computer, or that it does not have the model of your settings. A message that fails because the server is not running names it too, and `omega setup ollama` no longer says to start a server that runs and only has no model.
