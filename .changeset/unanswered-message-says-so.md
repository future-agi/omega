---
"@omega/cli": patch
---

Changed: when a message got no answer, because you stopped it or the chat closed first, the model is now told so with your next message. On routes that send two messages in a row as one, the stopped request read as a part of the next one. "Continue" or "try again" still goes on with it. The note is not shown and not saved. `/btw`, `/delegate` and `/plan` say it too.
