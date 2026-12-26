---
"@omega/cli": patch
---

Fixed: when you erase a fact, no chat is given your earlier request to remember it any more. Omega gives later chats a list of earlier work, and a request such as "please remember that ..." is kept out of it from then on. For a fact that you erased before the update, run the same `/forget <words>` once more. The answer says how many there are. The file of past turns (`~/.omega/trajectories/trajectories.jsonl`) keeps their text, and `/forget undo` lets them count again.
