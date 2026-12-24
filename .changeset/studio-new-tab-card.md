---
"@omega/cli": patch
"@omega/studio": patch
---

Fixed: a new Studio tab that needs the Studio key says so. It said "This tab lost its connection to omega dev." although it had never been connected; that sentence is now only for a tab that was open before. The tab of `omega dev` also names the `o` key again, which opens Studio from the terminal that runs `omega dev`.
