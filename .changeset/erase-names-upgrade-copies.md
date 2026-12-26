---
"@omega/memory": minor
"@omega/cli": minor
---

Changed: an erase of a memory now looks at the copies that Omega made of a memory file before an upgrade (`backups/upgrade-*` in the Omega home). While such a copy holds the text, or cannot be read, the erase is not verified, and the error output names the file whose removal completes it. Omega never deletes such a copy by itself.

- `omega memory delete <id> --verify` (or `--erase`) and `omega memory erase` then answer `verified=false` and exit 3, as for any other copy that is left.
- A plain `omega memory delete <id>` names the file and still exits 0.
- `omega_forget` of `omega memory mcp` answers `verified: false` with a `reason`. It looks only at the caller's own memories in the copy. The path is on the error output of the server only.
- `/forget`, `/delete --all` and the forget tool in `omega chat` name the file.
- `--json` answers and receipts have a new field `backupCopies`, given only when a copy is left: `file`, `recordIds`, `erased` and `reason` for each copy. The other fields stay.
- `eraseOwnedMemories` and `OmegaMemoryMcpServer` of `@omega/memory` take an optional `copyLeft(record)`, which answers why a copy they cannot see still holds a memory of `owner`.

Upgrade: a script that reads exit 0 or `verified=true` from an erase can now get 3 and `verified=false` when `omega` upgraded the memory file earlier. Read `backupCopies`, and remove the file it names. That file holds every memory of that time, so keep what you still need first. Then run `omega memory delete <id> --erase` for each id in `recordIds`. After `omega memory erase`, add `--receipt-out <receipt-dir>/<id>.json`: it renews the receipt, and `omega memory erase --verify-receipts` passes.
