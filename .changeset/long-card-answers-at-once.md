---
"@omega/cli": patch
---

Fixed: an approval card for a long file or command answers its keys at once. Each redraw of the card laid out the whole text again. With a file of 200 lines a key showed after about a second, and with a page of long lines, such as a small web page, only after many seconds, so the choice looked dead while Omega used a whole processor. The card now lays its text out once for each width of the window.
