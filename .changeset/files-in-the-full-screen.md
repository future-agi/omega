---
"@omega/cli": patch
---

Fixed: in the full-screen chat, a picture, a PDF, a sound or a film that the model does not take no longer disappears from a message without the model knowing. The question goes on with the name of the file, one line says that it was not sent, and the model is told that it has not seen the content. Omega's own tools can still open the file, such as a PDF for its text.
