---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: an answer of a model with Windows line ends is read like any other. The contract verifier gave "abstain" for a FAIL when a line followed the last counterexample, so nothing was sent back for repair. A society took an answer with a code block for prose and did not run the block. Thanks to Mukulyadav2004, who found it, and yuga-hashimoto, who sent a repair.
