---
"@omega/core": patch
---

Fixed: `edit_file` no longer writes a wrong indentation when `oldString` matches only without looking at indentation. The replacement now takes the indentation of the file at every depth, tabs or spaces. When the file nests the matched lines differently from `oldString`, the edit is refused and the lines are shown; before, a line could end up inside another block without a word.

Changed: when several edits of one call cannot be applied, the error names all of them, and for an `oldString` that matches more than once it says what encloses each place. `edit_file` adds `syntaxWarning` to its result when an edit leaves a bracket or string open, breaks Python indentation or JSON, or leaves a conflict marker, in a file that was fine before. The edit is still written. A host that sets `editDiagnostics` keeps its own checker only.

Fixed, with `salienceCompression` (on in `omega chat`): an output within its budget comes back unchanged; before, similar lines such as a column of numbers were dropped and not saved. A longer output that is shortened this way is saved in full, and the notice names the file. The excerpt of what is left out keeps the last failure as well as the first, is no longer filled with passing tests that have "error" in their name, and counts the lines and bytes that are still not shown. `terminal_exec` gives the same excerpt.

Changed: Omega's own file searches (`find_files`, and in `omega chat` also `file_search` and `workspace_search`) run at the same time as the other reads of a turn, up to `toolConcurrency`. An exact repeat still waits for the call it repeats, and a tool of your own with a `repeatPolicy` still runs alone.

Upgrade: nothing to do. An `oldString` whose lines lost their indentation relative to each other is now refused; copy the lines as they are in the file.
