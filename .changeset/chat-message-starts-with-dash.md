---
"@omega/cli": patch
---

Fixed: `omega chat "- milk and eggs"` sends the message. A message that started with a dash and a space was read as a flag and left out without a word. A word such as `-foo` is still read as a flag; to send one, write `--` before it. As with every message given this way, text piped into the same command is not read.
