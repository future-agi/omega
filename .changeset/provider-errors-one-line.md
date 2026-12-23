---
"@omega/cli": patch
"@omega/agent-harness": minor
---

Fixed: an error of a model provider is one line with the cause and the next step, not the provider's raw JSON. `omega run`, `omega eval`, `omega workflow` and `omega agents` now say, for example, that the model is gone and which command lists the others, that the account has no credit, that a limit is reached, that the model is not offered to this account, or that Google refused the key. The exit codes and the lines for a refused key and for a network failure are unchanged. With `--json`, `omega run` also writes `{ code, cause, next, detail }` to standard output, and `omega eval`, `omega workflow run` and `omega agents run` add the same object as `failure`; `code` is stable and `detail` is the provider's whole message, as are the `error` fields that were there before. `omega run --debug` still prints the full error.

`omega agents help` prints the help, and a command line without `--model` or `--workspace` ends with an example that works.

Added: `runOmegaAgentsCli` takes an optional second argument, `{ explain }`, with which the program that hosts it words its messages. Without it nothing changes.
