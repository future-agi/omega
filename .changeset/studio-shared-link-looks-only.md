---
"@omega/studio": patch
---

Fixed: a shared link to Studio (`omega dev --tunnel`) offers nothing that it then refuses. "Continue" and "Stop" of a turn that was cut off, "Stop" of a running one and "Respond instead" are off for who only looks, with the reason beside them, and the page speaks to them of no file to save and no run to start. An error of a run names the project's folder as `.` and the home folder as `~` there; the person who runs `omega dev` still reads the whole path.
