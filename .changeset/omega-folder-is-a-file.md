---
"@omega/cli": patch
---

Fixed: in a trusted folder where `.omega` is a file, or where the tools saved for the project cannot be read, `omega chat` in the full screen never finished starting. It starts now and says that these tools are left out and why. A tool that a team wants to save there is refused with the reason, and nothing is written over the file.
