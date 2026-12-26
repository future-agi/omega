---
"@omega/core": patch
"@omega/studio": patch
"@omega/studio-ui": patch
---

Fixed: a subagent session started with `createSubagentSessionTools` or a `SubagentSupervisor` goes on after a turn that ended well, also when its agent has `sandbox: { mode: "local" }`. It was ended in the moment the turn ended and showed as "Failed: exit code 1". The session now runs in a sandbox of its own that enforces exactly what the turn's one does, with a temp directory of its own, and everything it started ends with it: when it is done, fails or is cancelled, and when the process ends. A turn that is stopped, fails or meets a limit still ends the sessions it started; they are "cancelled", and Omega Studio says "Stopped because the turn ended". In `omega dev` and `omega serve`, deleting a chat, and stopping the deployment together with its running work, end the sessions that still go on. In `omega dev`, saving a project file loads the project again and ends them too, so a session that writes into a watched folder does not last there. `maxConcurrent` also counts the sessions that still run from earlier turns of the same chat, and the session tools find those by their id, also in an app that makes its supervisor anew for each turn. A sandbox that you hold yourself, one that your own code narrows, Docker and remote sandboxes are used as before.
