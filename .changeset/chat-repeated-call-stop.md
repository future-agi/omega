---
"@omega/cli": patch
---

Fixed: when the model of a line-mode or one-shot `omega chat` turn makes the same tool call sixteen times in a row with the same result, the turn now says why it ended without an answer: on a terminal in the chat, and for a script on standard error and in the `noAnswer` field of the `--json` record. A script's standard output, exit status and number of requests stay as in 1.9.0. At the prompt of a terminal the model is also told to change its approach every third time and to answer after 15 such calls, and a turn whose few repeated calls take turns, or that runs with `--lean`, now ends too instead of going on until it is stopped by hand; typing `continue` lets it go on. This earlier stop is for the prompt only: a one-shot (`-p`) goes on as in 1.9.0, at a terminal too. `OMEGA_TOOL_REPETITION_GUARD=advisory` keeps only those notices, and `off` turns both off, as in the full-screen chat.
