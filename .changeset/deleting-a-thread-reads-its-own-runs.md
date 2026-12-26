---
"@omega/studio": patch
---

Fixed: deleting a thread or a run, stopping a deployment and starting a turn of an Omega Agents chat take less time and memory on a store with many runs. They now read of the other runs only what decides: status, owner and chat session.
