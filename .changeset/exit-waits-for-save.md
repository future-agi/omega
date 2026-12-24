---
"@omega/cli": patch
---

Fixed: closing a full-screen chat said "session saved" although the last answer was still being written, for example on a slow disk. The exit now waits up to 10 seconds for a save that still runs and shows "saving the chat…". If the save does not finish in that time, the exit line says that the session is saved only up to an earlier message.

Fixed: an answer that was complete on the screen was sometimes saved with the note "[cut off: the chat closed before this turn finished]" when the chat was closed right after it. Only an answer that was really cut keeps that note.
