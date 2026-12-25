---
"@omega/cli": patch
---

Fixed: `/diff` no longer stops the full-screen terminal while it reads large new files, and it lists all new files when there are thousands. It read every new file whole, so a new 60 MB data file took the keyboard away for about a minute. New files are now read while they fit in 1 MB together. The others are listed with their size, and their content is read when you open them, up to 64 MB of one file. New files over 64 MB, which `/diff` left out without a word, are listed too. The text that `/review` sends is unchanged.
