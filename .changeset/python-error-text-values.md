---
"@omega/cli": patch
"@omega/studio-adapter-bridge": patch
---

Fixed: the error of a Python agent no longer repeats values from the run. When a LangGraph agent with a typed `context` refuses a value, the error still names the field and what was expected, and shows `[REDACTED]` where the value was. The same now holds for a Python callable, for the other Python frameworks, for the server's log line, for a failed step in Studio and in stored runs, and for the error in a thread's state and history. A value is found as the run sent it, and also quoted, escaped or in a URL. A value that the agent changed first, for example shortened it or encoded it in another way, can still show. The error codes are the same as before.

Upgrade: nothing to change. The text of a Python error can now show `[REDACTED]` in more places: for a string of four or more characters that the run was given, and for the value of an environment variable of eight or more characters, such as a model name. An error text of more than 5,000 characters is cut. Match on the error's `code`, not on its text. Runs and threads that failed before the upgrade keep the text they were stored with.
