---
"@omega/studio": patch
---

Fixed: `omega dev` says what to do when it refuses a caller. Under another host name it names `ssh -L` and `--tunnel`, for a page of another address `--allow-origin`, and a LangGraph client is told that `omega serve` answers it. That client read "no valid Studio key" before, also when it sent the right one.

The advice for an agent that was given a model object works when it is copied, and it comes for `agent({ model: provider })` too. When an entry of `omega.studio.json` has the wrong kind, the message says which one to write.
