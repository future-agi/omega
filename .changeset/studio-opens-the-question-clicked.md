---
"@omega/cli": patch
---

Fixed: In Omega Studio a row of "waiting for you" opens its own question. When one run asked two things at once, every row opened the first of them, with the focus, so the next key could approve the other one. The row also shows the name of the chat now. What a person changed on a tool call before approving it, and the reason, stay while they look at another page; before, the first arguments were back without a word, and Approve sent those. An approval step that names its own `input` shows that under "What you are approving"; it showed the text of the step before.
