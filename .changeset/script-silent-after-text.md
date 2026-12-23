---
"@omega/cli": patch
---

Fixed: in a script (`-p`, a question as an argument, piped input, `--json`) an answer that goes silent after some text no longer uses up one of the three tries a message has by default. A message with such an answer and three other failures gets its answer again, as in 1.9.0. With `--max-retries` it counts like any other request.
