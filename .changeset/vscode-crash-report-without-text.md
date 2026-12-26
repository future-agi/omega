---
"@omega/cli": patch
---

Security: a crash report of the VS Code extension no longer holds the text of the error. Like all other parts of Omega it sends the class of the error, a known error code and the lines of the extension's own files, and nothing of your files but their number.
