---
"@omega/studio-ui": patch
---

Fixed: in Studio's Schedules a new schedule's agent is chosen from a list by its name. A mistyped one was refused with "This schedule no longer exists." The next firing says the hour in the schedule's own zone too when that is another one than yours, and Refresh reads the recent runs again.
