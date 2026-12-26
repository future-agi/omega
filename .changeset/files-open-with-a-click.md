---
"@omega/cli": patch
---

Fixed: a file that Omega names in an answer, or in the row that closes a turn, opens with a click when it is there. `[Download report.csv](sandbox:~/report.csv)` stands there as `~/report.csv`; before, it was dead text with an address that no program knows. Omega makes the link itself, for a file that it has looked up in the open folder, your home or the folder for temporary files. Documents, pictures, sound and film and many source files open by themselves; for scripts, programs and everything else their folder opens. This holds in iTerm2, Ghostty, WezTerm, kitty, VS Code and other terminals that open `file:` addresses; in the others, over SSH, in tmux and on Windows the whole path stands there.
