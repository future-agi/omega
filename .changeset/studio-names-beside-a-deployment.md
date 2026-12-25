---
"@omega/studio-ui": patch
---

Fixed: behind `omega serve`, the names of the project and the agent stay in Studio's header on windows 900 to 1279 px wide. The name of a deployment took their room there, and both could be gone. The deployment's name now gives way first, then the caller's chip, down to its icon, and then the project's name. Beside an open chat's title the names are cut before the chip is.
