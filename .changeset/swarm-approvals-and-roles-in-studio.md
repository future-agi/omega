---
"@omega/studio": minor
---

Added: `startStudioServer` takes `swarmAccess`, which checks the caller's role on every request that needs the token, and `swarmInbox`, which serves the approvals of swarm workers beside the others. Only a person can decide one. Without them nothing changes.
