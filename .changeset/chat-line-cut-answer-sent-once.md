---
"@omega/cli": minor
---

Changed: in a line chat at a terminal, `omega chat` no longer sends a request again once text of its answer was printed. A connection that dropped, ended early or went silent part-way through an answer was sent again up to `--max-retries` times on most providers, so the half answer stood above the whole one and both were charged. The turn now fails and the text that arrived is saved in the session. That is so with `--lean`, which prints an answer as it comes. Any other line chat prints an answer once it is whole, so nothing of a cut answer was printed and the request is still sent again up to `--max-retries` times, but never through the gateway or on Amazon Bedrock. The full-screen chat still replaces the half answer.

Changed: a script (`-p`, a question as an argument, piped input, `--json`) still asks again for an answer that was cut off part-way, up to `--max-retries` times, and never through the gateway or on Amazon Bedrock. Refused requests, dropped connections and cut answers share that one count. Only the request that failed is sent again, not the whole turn with its tools, and the tokens of a cut answer are counted where the provider reported them. Plain output says on stderr that the answer was cut off and is asked for again.
