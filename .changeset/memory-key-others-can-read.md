---
"@omega/cli": patch
---

Fixed: when other users of the computer can read the key file of a project's encrypted memory, as after a fresh `git clone`, Omega does not use that memory, but `omega chat`, `omega serve`, `omega web` and `omega code-worker` said nothing about it. They now say so in one line on stderr, with the `chmod 600` command that puts it right. Exit codes and `--json` output are the same.

The line about a memory that came with a project now names a way for scripts that opens only that memory: `omega chat --memory-store .omega/chat-memory.json --project <folder name>`. Trusting the whole folder with `--trust-directory trusted` is named second.
