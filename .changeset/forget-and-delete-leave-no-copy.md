---
"@omega/cli": minor
---

Changed: `/forget` and `omega memory delete` erase as `omega memory erase` does. With a fact go the records of this project's past turns that have it in their words, which until now stayed in `trajectories.jsonl`, and the original PDF, image or recording that only the erased memory used. Afterwards the files are read again. When one cannot be read or changed, or has a damaged line that may have the fact, the answer names it and the fact is not called verified. `/forget undo` puts the past turns back too, as long as the chat is open, but not an original file.

`omega memory delete <id>` without `--erase` now takes the text out of the operation log as well, also removes the links to the record, and with `--json` answers with the `receipt`. It prints what it printed before, and more only when something is left.

Upgrade: `omega memory delete <id>` without `--erase` ends with 3, no longer with 0, when the record is deleted and a copy of it is left, such as with `--no-cascade` or in a copy from before an upgrade. An id that is not there still ends with 0. A snapshot of before still brings back what such a delete took; after `--erase` it does not. `--all-tenants` keeps the text in the operation log, beside who deleted it, and says so; `omega memory delete <id> --erase` takes it out.
