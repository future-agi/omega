---
"@omega/cli": minor
---

Added: `omega eval` and `omega simulate` check the settings of every judge before the first model call, so a wrong one no longer ends a run that is already paid for. They say next to the result what it does not show: a case that no judge checks, an expected answer the file format does not read, a tool that was a stand-in, and a judge's `model` or `temperature` that was not used. With `--json` these are `warnings`. A failed case shows why. `omega eval runs` shows the label of a run, and takes it in place of the id when one run has it.

Fixed: at a sign-in that asks you to accept a provider's terms, the first line of a paste is no answer: only typing accepts them. `omega serve` finds a LangChain or Deep Agents agent in a folder without `langgraph.json` when no file there names another framework, and a bridged graph gets your message, and answers, as text.
