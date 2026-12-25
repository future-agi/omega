---
"@omega/cli": patch
---

Fixed: `omega chat "what is in @shot.png"` sends the picture. Until now a one-line question, `-p`, a question on standard input and the chat without the full screen put the bytes of the picture into the message as text, so the model could not see it and you paid for the bytes. A model that takes no pictures gets the question with the name of the picture and is told that it has not seen it; one line says so, on stderr for a script.
