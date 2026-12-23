---
"@omega/cli": patch
---

Fixed: Backspace takes back a digit you typed in a list. In `/model` (providers and models) and on the model step of the setup tour, a digit moves the highlight, and it stayed there after Backspace, so Enter opened that provider or switched to that model. The highlight now goes back to where it was. In a login menu that opened by itself, a digit you take back at once no longer lands in your message, and Backspace now edits the text you typed there. On an approval card, Backspace after `3` puts the highlight back too, and no longer removes a character from the message kept under the card.
