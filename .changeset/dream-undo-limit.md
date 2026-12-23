---
"@omega/cli": patch
"@omega/memory": minor
---

Fixed: a dream that changes more memories than one undo can hold (4 MiB) no longer finishes without saying that it cannot be undone. `/dream` and `omega memory dream run` stop such a dream, take back what it did and say why. Add `--without-undo` to run it all the same; it then says that it has no undo.

Scheduled dreams run as before, without an undo when one cannot hold their changes; `omega memory dream schedule` says so. For your own code, `runDreamCycle` takes `requireUndo: true`, and the error has the code `DREAM_UNDO_TOO_LARGE`.

Upgrade: the type `DreamingErrorCode` has one more value, `DREAM_UNDO_TOO_LARGE`. Code that lists every value of this type needs a case for it.
