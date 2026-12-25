---
"@omega/core": patch
---

Fixed: on Windows, a permission request or answer is saved also when another Omega process is reading the file at that moment. Before, the save could fail with EPERM.
