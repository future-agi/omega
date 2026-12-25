---
"@omega/cli": patch
---

Changed: when a provider begins an answer and then stops sending, twice in a row, `omega chat` in line mode and in a script (`-p`, a question as an argument, piped input, `--json`) now ends the message after the second time. A script says so: "The provider stopped answering twice". 1.10.0 asked up to four times, and each time can take three minutes. This is what 1.9.0 and the full-screen chat do. With `--max-retries` the number stays the limit.
