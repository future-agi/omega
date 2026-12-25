---
"@omega/cli": patch
---

Changed: `/rewind --files` and `/rewind --both` never delete or overwrite a file at a path `file_move` used in those turns, also with `--include-unscoped`. They name what was moved or copied, with its old and new path, and a file that a move overwrote and that is not brought back. `--json` has them in `movesNotUndone`, `overwrittenByMoves` and `keptAtMovedPaths`; a script gets the lines on stderr.
