---
"@omega/cli": patch
---

Fixed: a second full-screen chat on one project no longer marks a command monitor (`/schedule when <command> then <prompt>`) as cancelled that you confirmed in the first one, and no longer says that it stopped. The monitor goes on in the window where you confirmed it, for as long as that window is open. After that, the next window stops it and says how to confirm it again, as before.
