---
"@omega/studio-protocol": patch
"@omega/studio-ui": patch
"@omega/studio": patch
"@omega/cli": patch
---

Changed: Omega Studio announces the clean-up of old chats and runs. The list of chats, the runs list and Help say how long a chat is kept, and how many runs the last clean-up removed and when, also for one that ran while the server was up. `OMEGA_STUDIO_RETENTION=off` keeps everything, in `omega dev` and `omega serve`. An `omega dev` that finds its port taken removes nothing before it has another one.
