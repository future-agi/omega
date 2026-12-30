---
"@omega/memory": minor
"@omega/cli": patch
---

Changed: the promotion queue, exported pages and receipts of a memory store are written into the folder they were opened in. When that folder is exchanged for another one while Omega works, the write is refused. `@omega/memory` exports `PinnedStoreFile` and `PinnedStoreDirectory` for this, and `writeFileAtomically` takes them as a third argument.

`omega memory put` takes `--user` as another name of `--owner-id`, like the other memory commands. A chat turn that a TrajectDB server could not take waits until that server has taken it. A chat of the same user in the same folder sends it when it next finds the server, and to no other one. Until then only its id waits in a file, so an erase of the turn leaves nothing of it there.

Upgrade: nothing to do. The third argument of `writeFileAtomically` is optional.
