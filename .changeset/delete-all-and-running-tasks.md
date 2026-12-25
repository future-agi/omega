---
"@omega/cli": patch
---
Fixed: `/delete --all confirm` now also counts for work that is still running. Automatic notes wait until the delete has ended, and what a background task finds that began before it is no longer saved in memory; the chat says so in one line. The result of the task is shown as before, and everything that begins after the delete is saved as always.
