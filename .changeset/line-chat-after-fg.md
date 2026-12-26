---
"@omega/cli": patch
---

Fixed: the line chat (`omega chat --no-tui`) goes on after Ctrl+Z and `fg`. Before, it ended there without a word, also at a question. A chat that ended this way is saved: `omega chat --continue` opens it again. A question that was open, for a command, a file or a folder, is written once more with all it asks about, because the shell may have pushed it off the screen. The same holds for `omega setup` and for a sign-in that asks in the terminal: a key that was typed in part before the stop stays hidden and counts as a whole. A command that asks only once, such as `omega deploy` before a teardown, `omega hooks import`, `omega hub`, `omega permissions trust-directory` and `omega permissions watch`, takes no answer after a stop: it says so and does nothing. Run it again to be asked again.
