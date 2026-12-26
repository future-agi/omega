---
"@omega/cli": patch
---

Fixed: In Omega Studio a row of "waiting for you" opens its own question. When one run asked two things at once, every row opened the first of them, with the focus, so the next key could approve the other one. The row also shows the name of the chat now. What a person changed on a tool call before approving it, and the reason, stay while they look at another page; before, the first arguments were back without a word, and Approve sent those. The change also stays when the run asks the same again after another of its questions was answered; when it asks for something else, the page says so and starts anew. **Approve all** asks first when something was changed and not sent. After **Decide** on one question, the row of another opens that one, and that one is approved. An approval step that names its own `input` shows that under "What you are approving"; it showed the text of the step before.
