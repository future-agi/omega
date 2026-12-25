---
"@omega/cli": patch
---

Fixed: `omega memory erase` and `/delete confirm` name the local files that still hold what was typed in an erased chat. With `--blocks --transcripts` the last line read `not erased here: nothing` also when the records of past turns (`~/.omega/trajectories`), the input history of the full-screen chat (`~/.omega/chat-input-history.jsonl`) or a message typed there and not sent (`~/.omega/composer-drafts`) still had the text. Now it names these files and says how to remove the text by hand. The input history names no chat: a line in it that was typed after the erased chat began, and is not in the saved chat, is named as one that may be of it. It also names a file that cannot be read, and a TrajectDB server that is set, because copies may be there. With `--json` there are new fields for this, such as `trajectoriesLeft` and `promptsLeft`; the others stay as they were, and so do the exit status and the answer when nothing is left.

Upgrade: an erase by `--sessions` or `--workspace-id` that you made with an earlier version left these files as they were, and the same erase again finds no session any more. If you need the text gone, look for it in these files yourself.
