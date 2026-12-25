---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when you stop one member of a team on the board (Society Watch), the part it was doing now stays stopped. Before, Omega could start another team that did the same part again. The rest of the team goes on and takes the parts that member had not started. The card at the end and the answer name the part you stopped and say that it is not done, and it is tried again only when you ask. In `@omega/core`, `runSocietyTree` grows no helper for the part of a member stopped with `SocietyTreeControl.stop`, nor for a part that needs it, and the `terminationReason` of a run that misses nothing else starts with `stopped by`.
