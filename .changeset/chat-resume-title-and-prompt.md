---
"@omega/cli": patch
---

Fixed: `omega chat --resume "<title>" "<prompt>"` at a terminal sends the prompt to the saved chat with that title and ends, the same as `omega chat --continue "<title>" "<prompt>"`, and the same as in a script. It read all the words as one title, opened a new chat and did not send the prompt. When no chat has the title, nothing is sent and the command ends with 1. A title of several words needs quotes.
