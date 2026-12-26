---
"@omega/cli": patch
---

Fixed: When Omega shows you changed lines in its answer, the numbers in front of them are the real ones, or there are none. The agent often writes changed lines without saying where they stand in the file. Omega then counted from 0 in every file, so a change in line 11 stood there as line 0.
