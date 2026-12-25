---
"@omega/cli": patch
---

Fixed: the full-screen chat no longer puts a message back because of a file that it names. When no such file is there, as in `save the chart as @out.png`, the name is ordinary text. When a file is too large or cannot be read, the question goes on with its name, one line says why, and the model is told that it has not seen the content. The other files of the message are sent.
