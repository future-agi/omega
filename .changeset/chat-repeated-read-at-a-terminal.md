---
"@omega/cli": patch
---

Changed: when the model of an `omega chat` turn at a terminal makes the same read or search three times in a row and the result is the same each time, the third one tells it so and asks for a different path or query. A file that has changed since the last read is always read. When standard output is not a terminal, or with `--json`, every read runs.
