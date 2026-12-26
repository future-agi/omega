---
"@omega/cli": patch
---

Fixed: on Windows the card of an edit now offers "Yes, and all edits in shop in this chat" too, where `shop` is your folder, and the answer holds, as on macOS and Linux. It covers edits, new files and renames; when a command of the folder runs without a question, the choice says that it covers what that command runs too. Settings files, programs such as `build.cmd`, and names that Windows can take for another file still ask each time.
