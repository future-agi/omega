---
"@omega/cli": patch
---

Fixed: when Omega itself breaks on a message, the full screen says so and offers `/retry`. It no longer says "Use /model to choose another model.", which did not help. A key that was copied with a character no key has, such as an ellipsis or a line break, is named as the reason.

Fixed: a new file of more than 999,900 characters no longer ends the turn before its approval card. Omega tells the model to write it in parts, and the card of text added to the end of a long file shows exactly that text. Before, such a card could only be answered with no.
