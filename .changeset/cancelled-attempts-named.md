---
"@omega/cli": patch
---

Fixed: when you cancel a background task that makes several attempts (`/background coder --tries 2 <task>`), the chat now says where the work of each attempt is: the patch it was saved in and how to take it, or the folder that still has it. It was saved before as well, but only a hidden folder of the project showed it. `/task <id>` says the same later. A cancel that comes while the attempts are still starting now stops the start: before, the next attempt ran on, and `/tasks` did not list it. Esc while a task is starting, where the row says "Esc stops", is now its cancel as well and says what had been sent.
