---
"@omega/cli": patch
---

Fixed: in the line chat (`--no-tui`), a line that has nothing to do with the answer, such as one about a background task that has ended, comes after the answer, on a row of its own. It could stand right behind the last word of the answer. In a pipe, with `-p` and with `--json`, such lines go to stderr, so a script reads only the answer; so does the one that says that helpers can only propose changes in a folder without git. Work that helpers of earlier chats left behind is said in plain words, with the command that removes it; at a terminal `/tasks` shows it.
