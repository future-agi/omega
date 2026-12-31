---
"@omega/studio": patch
"@omega/studio-ui": patch
"@omega/cli": patch
---

Fixed: runs from an older run file (`omega dev --legacy-store`, or `.omega/studio-runs.json`) open from the Runs page, on their own read-only trace, also when their workflow is not in the project; a click on one did nothing. An old run file that cannot be read, such as one encrypted on another computer, no longer takes Studio's own runs with it: `omega dev` leaves it out and says so when it starts.
