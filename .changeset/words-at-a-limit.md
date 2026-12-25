---
"@omega/core": patch
"@omega/agent-harness": patch
"@omega/cli": patch
---

Changed: when a cost or token limit stops the work, the message names the limit, what is used and what is left: "Cost limit reached ($3.80 of $4.00 used). The next call to openai:gpt-6-luna could cost more than the $0.20 that is left. Raise the budget (maxRunUsd) to go on." The last sentence names the option that raises the limit: `maxRunUsd` or `maxRunTokens` in a program, `--spend-max-usd` or `--spend-max-tokens` for `omega code-worker`. When `--max-budget-usd` stops a chat, the message it was working on is saved with the work so far, and the words say so and give the command that goes on with this chat: `omega chat --continue --max-budget-usd 10` for a person, `omega chat --session <id> --max-budget-usd 10 -p "<next message>"` for a script, with a limit above what is spent. A chat that cannot keep such a limit, because the price of its model is not known, says what to do instead. The error's name, `dimension`, `limit` and `projected` are unchanged.
