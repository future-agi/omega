---
"@omega/cli": patch
---

Added: A chat that is opened again has its steps: "All steps of this chat" shows them with what they printed, the row about the work stands below each answer again, and "Files of this chat" knows what was new and what was changed. This holds for `--continue`, `/resume`, `/fork` and `/rewind`. The steps stand in the folder of the chat, readable only by you, with keys masked, and go with it when you delete it. A chat keeps about 40 MB of them at most and all chats of a project about 256 MB; then the oldest outputs go first. Of messages from an earlier version no steps are kept, and the list says so.

Changed: "All steps of this chat" under Down opens the list, also when only one step was taken. Its hints name no letters any more: Up, Down, Enter and Esc are enough. A long step says how many lines Down still shows.
