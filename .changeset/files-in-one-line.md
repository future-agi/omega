---
"@omega/cli": patch
---

Fixed: a PDF, a sound or a film named with `@` in `omega chat "..."`, `-p`, on standard input or in the chat without the full screen no longer goes into the message as text. It is sent as a file to a model that takes it. Any other model gets the question with the name only and is told that it has not seen the content; one line says so, on stderr for a script. Omega's own tools can still open the file, such as a PDF for its text. The estimate of what a message will cost no longer counts the bytes of such a file as text.
