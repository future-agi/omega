---
"@omega/cli": patch
---

Fixed: leaving a chat no longer loses the last answer of a background task. When the model had already given it, `/exit` dropped it although it was paid for. Now the chat first saves it, which takes up to three seconds in line chat and one second in full screen.
