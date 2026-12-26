---
"@omega/studio-ui": patch
"@omega/cli": patch
---

Fixed: In Chat in Omega Studio, the card of a tool call that waits for approval scrolls as one on a phone and in a low window, so that the arguments and **Edit arguments** can be read and reached there. In a low window the message box shows only its row with **Stop** while the question waits, and the run settings give their room to the card; both come back with the answer, and what was typed is still there. The key `a` approves only when **Approve** is in view: otherwise the first press brings the card to it. A line right above the buttons says there what is approved, such as "wire · Amount 300 · To Harbour Works Ltd · 4 more", with the values as they are sent.
