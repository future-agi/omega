---
"@omega/cli": patch
---

Fixed: when no data has come for 30 seconds, the activity line of `omega chat` now says `esc to stop, then ↑ to resend`. The two keys stood side by side as if either would do, but ↑ without Esc leaves the first turn running.
