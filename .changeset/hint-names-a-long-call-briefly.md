---
"@omega/core": patch
---

Fixed: after a long file write failed, every later request of the run carried its text twice more, and once more again after the third failure. Now it is named by its path only, and a long command by its first line. Measured with a file of 100 KB: 125 KB a request in place of 333 KB, and on servers that want a strict order of messages the next request leaves after 0.2 s in place of up to 3.7 s.
