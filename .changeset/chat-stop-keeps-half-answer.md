---
"@omega/cli": patch
---

Fixed: in the full-screen chat, a half answer is no longer lost when you press Esc or Ctrl-C while the chat asks again. When the connection drops, the chat takes the half answer down and asks once more. Stopping in that moment left it out of the screen and the session, so `continue` went to the model without it. Now the longer of the two parts comes back and is kept.
