---
"@omega/hub": patch
---

Fixed: a live run of the Hub entry `incident-team` makes at most the thirty model calls that it promises. The planner and the members each had a budget of thirty. A run that uses all of them says so.
