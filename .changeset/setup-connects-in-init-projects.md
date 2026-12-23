---
"@omega/cli": patch
---

Fixed: `omega setup` in a folder made by `omega init` connects a model again on a computer that cannot run the sandbox of that project (Windows without Docker). It stopped with "Not ready to chat" and exit code 1 before its first question, although the chat works there without shell commands. It now asks, stores the key and says which part does not work. With a model already connected it still exits 1 and also names the command that starts the chat; `--json`, the headless flags and a run without a terminal are unchanged.
