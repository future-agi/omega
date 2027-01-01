---
"@omega/cli": minor
---

Added: `/merge-task` brings the binary files of a background task over, byte for byte, in a directory that you trust with `auto-edit` or `full-access`. A file that your project changed in the meantime stays as it is, and nothing is copied into a hidden or protected place. What is left out is named with the command that brings it.
