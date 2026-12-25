---
"@omega/cli": patch
---

Fixed: Omega knows the earlier turns of a project in your home folder as this project's. `/trajectdb` said `0 in this workspace` for every such project. It also concerned what comes along with a longer request: up to three similar earlier questions came, but the project's own ones did not go before those of other projects, and the model was told that they were from elsewhere. Nothing has to be recorded again.
