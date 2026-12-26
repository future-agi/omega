---
"@omega/cli": patch
---

Fixed: `/delegate`, `/btw`, `/plan`, an agent in a saved workflow, `omega chat --no-tui`, `omega chat -p` and `--json` went on for ever when the model tried ever new steps that all found nothing. After 50 such steps in a row Omega now asks the model what it looks for, as in a message of the full-screen chat: a model that says so goes on, one that goes on without a word gets 16 steps more and then says what is done and what is missing. The same step again and again ends such a run after 32 in a row that brought nothing new, as in a message; a longer round of steps, such as the same six checks over and over, ends sooner than before. A run that finds something now and then has no limit, as before. The output and the exit status of a script are those of an ordinary end; without `--json`, one line on stderr says that it is not finished.
