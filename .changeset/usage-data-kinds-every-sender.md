---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: usage data from `omega serve`, Studio and the SDKs now follows the same rule as the terminal app: every field has a declared kind (yes or no, a number, or a word from a fixed list), and any other value is dropped. Crash reports from the Python client and the VS Code extension no longer hold the message of an error, a source line or the name of one of your files. Model ids from Omega's own catalog are now counted under their full name.
