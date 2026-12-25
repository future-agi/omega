---
"@omega/memory": patch
"@omega/cli": patch
---

Fixed: a message in `omega chat` gets slower much less with every earlier chat in the project. For each message Omega looks at the project's memory file ten times, so that a memory deleted meanwhile is neither sent nor used, and each look decrypted, parsed and compared the whole file, also when nothing had changed. The file is still read at each look, with the same checks on the path and on links, but it is decrypted and checked only when its text is another one than the text Omega last checked or wrote itself, and only the memories the search may return are compared again. On our test machine a message that runs one command took 0.7 seconds instead of 1.5 in a project with 265 earlier chats. Every save is written as before, and what another window or process writes is seen as before. Omega now keeps the text of the project memory file in memory, so it uses more memory with a large file: about 240 MB instead of 130 MB with a 20 MB file.
