---
"@omega/agent-server": patch
---

Fixed: on Windows, `omega deploy` no longer leaves a source file out of the bundle because it was made right before or after the bundle file you write to or your credential file. NTFS gives such files neighbouring numbers, which Omega read as the same file.
