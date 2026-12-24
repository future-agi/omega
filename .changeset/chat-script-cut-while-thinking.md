---
"@omega/cli": patch
---

Fixed: in line mode and in a script (`-p`, a question as an argument, piped input, `--json`) a connection that drops while the model is still thinking no longer ends the turn after one or two requests. The request is sent again up to `--max-retries` times, 3 by default, as in 1.9.0, inside the one count for refused requests, dropped connections and cut answers. Without `--max-retries`, a request that went silent no longer uses up one of the three tries.
