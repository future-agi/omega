---
"@omega/core": patch
---

Fixed: Claude through OpenRouter or another Chat Completions address goes on when the tools or instructions change in the middle of a turn. Such a change can make Claude refuse its own earlier thinking with a 400 ("bound to a different conversation"), which ended the turn. Omega now leaves that thinking out and sends the request again, as one of the retries you allow with `--max-retries`.
