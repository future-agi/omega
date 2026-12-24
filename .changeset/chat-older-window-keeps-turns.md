---
"@omega/cli": patch
---

Fixed: a chat that is also open in a window of an older version of Omega keeps the turns of the newer window. An older version writes only its own turns when it saves, and the newer window then took the missing ones for removed. Now its next save puts them back where they were, and it checks once more when it closes. A `/rewind` or `/compact` in the older window does not hold while a newer window is open; `/delete confirm` there does. At the start and under the last line it names an older window that is still open, because what that window saves after the newer one has closed stays. The next time you open such a session, it says that messages can be missing.
