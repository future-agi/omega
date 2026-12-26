---
"@omega/cli": patch
---

Fixed: `/forget`, the chat's forget tool and `omega memory delete` also reach what Omega keeps for its teams. A fact that the model saved with its `remember` tool has a copy there, and that copy goes with it, for the teams of all projects of this computer, which share that place; the fact that another project remembers stays there. When that place cannot be changed, the answer says so and does not call the fact confirmed.
