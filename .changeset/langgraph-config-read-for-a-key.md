---
"@omega/cli": patch
---

Fixed: `omega dev` no longer hangs when a key is pasted into Studio while the project's `langgraph.json` is a pipe or a link to a device, and a very large one no longer holds it up. It is read like the env file it names: only a regular file inside the project, up to 1 MB.
