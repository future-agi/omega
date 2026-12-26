---
"@omega/cli": patch
---

Fixed: a message written in one `omega chat` window no longer disappears when another window with the same session saves. Each save adds what that window changed to what is saved already, so a new turn, a `/rewind` or a `/compact` in one window keeps the other window's turns, and a question stays beside its answer. A chat says when its session is open in another window, and once when that one has added turns: `/resume <id>` loads them, `/fork <name>` goes on alone.

Fixed: a chat deleted with `/delete confirm` no longer comes back from another window that still had it open. That window drops its messages before its next turn or command, and says so. As before, `/delete` does not touch what Omega has in the project memory.

A window of an older version still writes over the others, so messages of a newer window disappear when the older one saves last. The newer window puts them back with its next save and when it closes, and names the older one. Type `/restart` in the older window while the newer one is open.
