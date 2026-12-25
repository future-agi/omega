---
"@omega/memory": patch
"@omega/cli": patch
---

Fixed: when another program replaces the memory file during an erase, `omega memory delete <id> --erase` and `omega memory erase` say so and name the next step. The delete printed `NOT erased` for a record that was already gone. It now prints `not in this file`, and under the receipt: "Not in this file, but not verified: another program replaced the memory file while this command ran. Close the other program, then run the same command again." `omega memory erase` names the command that checks such records again once per memory file, with its `--store`. The receipt still reads `verified: false`. The exit status and the fields of `--json` and of the receipt stay as they were.
