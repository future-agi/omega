---
"@omega/cli": patch
---

Changed: in `omega chat --fullscreen` you can read an answer from its start while the rest is still being written. The running answer is part of the scrolling chat now, and what you read stays where it is, whatever arrives below and when the answer is finished. One line at the bottom says how much is new, for example `3 new lines · Enter goes down`; End does it too. The line about older messages at the top is gone. Scrolling far up in a long chat no longer gets slower the further up you are.
