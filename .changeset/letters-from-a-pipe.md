---
"@omega/cli": patch
---

Fixed: `omega chat -p` says on stderr when letters from the pipe were in another encoding than UTF-8 or UTF-16 and had to be replaced, as cmd.exe sends them, and after a minute that it still reads a pipe which stays open, such as `tail -f`. A text in UTF-16 without a mark is read right in every script, as long as it has a line end or a blank. When a run marks its owner's words, only what you typed counts as yours, not what came through a pipe.
