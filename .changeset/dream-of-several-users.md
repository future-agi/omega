---
"@omega/cli": patch
---

Fixed: `/dream` in a chat keeps to the memories that chat may use, also when it lists and undoes dreams. `/dream rollback` refuses a dream that changed memories of another user, changes nothing and names the command that undoes it for every user (`omega memory dream rollback <id> --store <file>`). A dream that was stopped halfway over the memories of several users can still be undone completely with that command, and what it noted is deleted only after that. `/dream history` and `/dream status` list every dream; with `--json`, a text that belongs to another user is replaced by a line that says so, and every field stays.
