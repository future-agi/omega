---
"@omega/core": patch
---

Fixed: a saved workflow checkpoint that has no input is read back without one. It got the input of an earlier checkpoint. Checkpoints that a workflow run writes always hold their input, so this concerns only checkpoints that your own code puts into a run store. Thanks to labishbardiya, who found it and sent a repair.
