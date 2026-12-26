---
"@omega/cli": patch
---

Changed: when you allow scripts or tools of your project, or edits in a folder, "in this chat", that now also holds when you open the same chat again on this computer, in the same folder. The chat says so at its start, and `/approve clear` takes it back. A copy of the chat, a new one, and a chat that somebody else changed begin without it, and it ends when the folder is no longer trusted, when a script has changed, or after 30 days without use. Where your computer cannot hold commands inside the folder, scripts and tools are asked about again after another commit was checked out or other packages were installed. Every other answer says that it holds "until you close Omega".
