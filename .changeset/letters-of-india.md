---
"@omega/cli": patch
---

Fixed: text in Hindi, Tamil and the other scripts of India stays inside its frame. Omega counted a letter and the sign beside it as one cell where terminals draw two, so rows of an approval card or a list ran over the right edge and pushed the top of the card out of the window. While you typed such text, old rows of the input line stayed on the screen, the cursor stood beside the letter, columns of a table and of the command menu did not line up, and the ends of rows in the list of steps were cut. Everything is now counted the way terminals draw it. Measured in tmux 3.4, iTerm2 3.7 and the console of Linux 7.0; not measured in the Terminal app of macOS, GNOME Terminal, xterm, kitty or Windows Terminal. Where a terminal draws such text in fewer cells, there is a little more room.
