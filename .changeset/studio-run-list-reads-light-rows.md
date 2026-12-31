---
"@omega/studio": patch
"@omega/studio-protocol": patch
"@omega/agent-server": patch
---

Fixed: one run of many rounds that has ended no longer makes the list of runs in Omega Studio slow for everybody, and a run with a result of some megabytes slows it far less. A list, a filter, the next page and the numbers above it read a small row for each run and not every run with all its saved points, on the project's own store and on a run store URL. What an earlier version stored is read as it is.
