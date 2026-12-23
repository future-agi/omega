---
"@omega/cli": patch
---

Fixed: what happens to scheduled tasks when a folder is trusted, or no longer trusted, while its chat is open.

- A one-time task that is running at that moment is not reported or run again by the next chat. After the folder was no longer trusted, the next trusted chat said that the task had not run and started it again, although you had said yes and it had finished. After the folder was trusted, the next chat said that the task was cut off.
- Tasks made before you trust the folder are no longer lost when Omega cannot write `.omega/scheduled-tasks.json`. They stay in the list and run while the window is open. Omega says that they are not saved, and saves them as soon as it can write the file.
