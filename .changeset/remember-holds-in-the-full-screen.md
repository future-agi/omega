---
"@omega/cli": patch
---

Fixed: "remember that ...", "always use ..." and "from now on answer ..." are kept in the full-screen chat with every model. Whether such a message was saved for later chats was up to the model, and a small one often answered without saving anything. Omega now saves it itself, for this project, when the model did not, and says so in one line. `--no-learning` switches it off, and `/forget` removes a fact.
