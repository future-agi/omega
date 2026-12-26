---
"@omega/cli": patch
---

Changed: `/rewind` without options lists your own messages in the full-screen chat, the newest first, with the files that Omega changed for each. Choose one, and Omega asks: "Chat and files", "Only the chat" or "Not now". Before, it took the last exchange away at once, without a question, and left the changed files as they were. The text of the message comes back into the message box, and the longer chat stays among your saved chats, so nothing you said is lost.

"Chat and files" takes back a file only when it is still as Omega left it. A file that you or a command changed since stays as it is, and Omega names it before you decide. What commands did, such as an install, is not taken back, and Omega says so. `/redo` brings the files back.

`/rewind` with a number or an option, and `/rewind` in the line chat, work as before.
