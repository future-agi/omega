---
"@omega/cli": patch
---

Fixed: a file or a picture dragged onto the window as the first thing in a message was taken for a command: `Unknown command /users/…`, with `/model` offered while it stood there. A line that begins with a path, or with a file at the top of the disk that exists, is now a message, in the full screen and in the line chat, and a picture named that way reaches the model. A command of your own that has such a name still runs.
