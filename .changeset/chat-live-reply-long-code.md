---
"@omega/cli": patch
---

Fixed: while a reply with long code lines streamed in the chat, it could take more rows than the screen had left, and the `omega` heading and the count of earlier lines were pushed off the top. The chat counted one row for each code line, but long lines wrap. It now counts the rows the code box draws, for wide characters, emoji and tabs too, and shows as much of the newest code as fits.
