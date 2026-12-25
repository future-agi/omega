---
"@omega/cli": patch
---

Fixed: `omega memory erase --transcripts` finds the records of past turns that an earlier erase could not remove. When a file with these records could not be changed, for example because another program held it open on Windows, the chat sessions were erased and a second erase no longer knew which records were theirs: it ended with 0 or "0 records erased" and did not name them. The erase now notes such sessions in `.omega/deleted-turn-records.json`, as `/delete` does. The same erase, a later one that would take these sessions, and `/delete --all` look for the records again, erase them or name them. While a chat of the same name is open, its records stay. An erase and a delete also look in the files that a stopped replacement of such a file leaves beside it on Windows (`trajectories.jsonl.<id>.old`), and `/delete` names the file it could not change.
