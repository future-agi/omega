---
"@omega/cli": patch
---

Fixed: a full-screen chat started with a plain `omega chat` now reports a crash, as every other command already did. The report holds the class of the error, a known error code and the places in Omega's own files, never the text of the error or a path of yours. The first unhandled promise rejection of a chat, which leaves the chat open, is counted as its own event. A broken pipe of a program that Omega started now counts as a crash; when Omega's own terminal or output pipe closes, nothing is reported. No switch is weakened by this: `omega telemetry off`, the environment variables, managed settings and the user's config apply as before.
