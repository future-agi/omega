---
"@omega/cli": patch
---

Fixed: a slash command that opens a panel, such as `/model`, `/theme` or `/resume`, now works on the start card (`how do you want to start?`) of the full-screen chat. The panel opened behind the card, so Enter seemed to do nothing. It now opens in front of the card, and closing it brings the card back.
