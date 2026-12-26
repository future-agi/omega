---
"@omega/cli": patch
---

Changed: a background task is given the messages of the chat when it begins. When such a task still works, `/delete confirm` now says which one, and that deleting stops it. Files it has changed stay; from a checkout of its own they are saved as a patch, and the receipt says where. A second `/delete confirm` stops it, waits until it has ended, and then deletes the chat. If it runs in another window, or cannot be stopped, nothing is deleted, and the chat says so. The tools of the model see no task of a deleted chat, while `/tasks` still shows it to you. What `/goal` and `/side` had set in the chat goes with it, and is named before and after. `/new` leaves it, as before. `omega memory erase --transcripts` erases nothing while an open window runs such a task.

Upgrade: with `--json`, `/delete confirm` stops such a task without asking first. `omega memory erase --transcripts` has a new refusal, `MEMORY_ERASE_CHAT_AT_WORK` (exit 1).
