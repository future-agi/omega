---
"@omega/cli": patch
---

Fixed: when `omega memory erase` takes a fact that you asked Omega to remember, it also takes the local records of the project's past turns that have it in their words, such as "Please remember that ...". Until now they stayed in `trajectories.jsonl`. Only the turns of the person whose fact it was go, and only those of the project folder: records of the same words in other folders stay and are counted (`trajectoriesElsewhere` with `--json`). `--dry-run` counts first. With `--org-id` none go, because a past turn names no organization. `/forget` and `omega memory delete` are as before: they keep such a turn out of later chats, and the file keeps its text.
