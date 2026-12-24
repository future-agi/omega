---
"@omega/cli": patch
---

Fixed: in line mode and in a script (`-p`, a question as an argument, piped input, `--json`) a request that brought nothing at all within the time limit is sent again, also on Anthropic with its web tools on, as in 1.9.0. Two such requests in a row end the message. Once a part of the answer has come, a request with tools that the vendor runs is not repeated after a silence. With `--max-retries` the request counts like any other, and with 0 it is sent once.

Upgrade: in 1.9.0 a request that brought nothing was sent once more even with `--max-retries 0`. Now the number is a hard limit: a script whose request goes silent can end with exit status 1 where 1.9.0 got an answer. A higher number, such as `--max-retries 3`, brings the second try back.
