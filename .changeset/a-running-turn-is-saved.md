---
"@omega/cli": patch
---

Fixed: a chat whose process ends in the middle of a turn, in a crash or because the terminal was closed, keeps the question and the list of what had run. Before, nothing of that turn was saved. The chat now saves a running turn half a second after a tool begins or ends; a very long chat is saved less often, so that this takes at most a twentieth of the time.
