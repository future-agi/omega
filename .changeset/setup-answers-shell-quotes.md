---
"@omega/cli": patch
---

Fixed: when a shell takes the quotes out of the JSON after `omega setup --answers` (Windows PowerShell and cmd do), the error says to save the answers in a file, and a file written by Windows PowerShell (UTF-16) is read.
