---
"@omega/cli": patch
---

Fixed: making the window smaller while a question stands in the full-screen chat, such as an approval, the question about a folder, `/undo`, `/logout` or the card after a sign-in ended, no longer deletes what stood in the terminal before Omega, and the question stands whole at once. Before, its upper rows were missing until the next key, and a line of the chat could go with them. Making the window narrower can still leave the upper rows of the old question above the new one: the terminal itself has moved them there. Only the last one takes keys.
