---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: in a chat that was started in a home folder with very many files, a shell command starts within a second. Before each command, and again after it, the chat read every file of the protected folders there, such as `~/.omega` and `~/.config/gcloud`, which could take minutes. It now looks at them for about 0.2 seconds. A folder that is not read to its end by then stays protected: the system refuses every write to it, and the result of a command says when something that a link in it leads to elsewhere changed meanwhile; or the chat searches it after the command for anything that changed. On a network disk, and where neither is possible, it still reads them in full.
