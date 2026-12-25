---
"@omega/cli": patch
---

Fixed: `omega chat` answers again when the name of its memory file fits the system's limit and the name of its key, `<file>.key`, does not: a `--memory-store` name of 252 to 255 characters, or on Linux a `--workspace` path of 4,068 to 4,071 characters with a prompt or in a script. The chat ended with 1 and the code `ENAMETOOLONG`. It now says in one line that this memory is not used, and goes on. `omega memory list` and `omega memory search` answer again too with such a name after `--store`.
