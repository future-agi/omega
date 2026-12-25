---
"@omega/cli": patch
---

Fixed: a file change, a command and a web page can be approved in a terminal with few rows, as inside an editor. With 15 rows or fewer, the approval card of a change of one line did not fit. It said "window too small to approve", and no key could allow it.

- The choices, the file and the first line of what is asked now always stand on the card. What has no room is counted there, as in "+12 lines, v shows them", and Omega takes no yes before `v` has shown everything that needs reading.
- The full view behind `v` uses nearly the whole window when it is small.
- The folder question can be answered with "trust" in a window of 8 rows.
