---
"@omega/core": patch
---

Fixed: when a person changes a shell check of the `contractVerifier` while approving it, the verifier is now told which command ran, with its output. Before, it got only the output, so it could pass or fail the work by a check that never ran.

Upgrade: nothing to do. A check approved as it is, or run without approval, is answered as before.
