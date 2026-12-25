---
"@omega/cli": minor
---

Added: in the full-screen terminal, `/diff` opens a list of all changed files, tracked and new, with their added and removed lines. Enter opens the diff of one file, which scrolls inside the window, and Esc goes back. `/diff <path>` opens one file at once, by its path or by the end of it. The diff still goes to the transcript too. An external diff tool, colours, name prefixes and `diff.submodule` from your git settings no longer change it, so a submodule that moved shows the two commits it moved between.
