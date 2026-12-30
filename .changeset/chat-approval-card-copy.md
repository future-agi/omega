---
"@omega/core": minor
"@omega/cli": patch
---

Added: `UnifiedDiffOptions.changedMiddle` lets `unifiedDiff` diff only the changed middle of a file pair past its size budget instead of returning an empty string.

Fixed: in chat, a `web_fetch` whose every target is not an http(s) URL gets no card; a recursive `file_delete` card of a folder says it deletes everything under it, while one of a plain file is asked about as a file; a `file_write` card shows a small change to a long file as a diff, and a change too large to show is refused before any card instead of after a yes; the card of a `file_move` that replaces a file says that `/undo` brings it back whenever the chat's undo keeps it, also for binary files and files over 1 MiB; a tool call held on an approval card reads "awaiting approval" instead of "queued"; moving to an approve choice on a card whose hidden lines are not reviewed yet says why; and the `readonly` and `ci-strict` profile descriptions say the network is off for the shell only.
