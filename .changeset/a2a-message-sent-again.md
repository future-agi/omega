---
"@omega/cli": patch
---

Fixed: over A2A, a message that answered a task's question and is sent again never answers the question after it, also when the server was started again in between or another server with the same runs takes it. You get the task as it is. Omega keeps a hash of the message's `messageId` with the answer in the run; until now it knew the message only until the server stopped. A message with a new `messageId` is a new answer, whatever its words.
