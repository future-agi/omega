---
"@omega/cli": patch
---

Fixed: in the full-screen chat, Ctrl-S works while an approval card is open. It did nothing there, and the message stayed in the box. It now does what it does without a card: it sends your message to the running turn. The step that waited for an answer is denied, so the turn reads the message at once, and nothing is approved. With nothing typed it says so and the card stays. Ctrl-C still stops the turn.
