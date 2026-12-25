---
"@omega/cli": patch
"@omega/agent-harness": minor
---

Changed: the yes/no questions of `omega threads`, `omega hooks import`, `omega setup --apply`, `omega permissions watch --interactive` and `trust-directory`, `omega deploy` and `omega hub run`, and the approval question of `omega-agents`, take only an answer that is typed at them. A pasted block, or a line sent before the question is on the screen, is not taken as an answer: one line says so and the question stays open. Ctrl-C and Ctrl-D end a question without a yes, also while a paste is still arriving.

Upgrade: `--yes` and piped input work as before. A script that types into a terminal must wait until the question is shown, send the answer as a line of its own and send nothing for a quarter of a second after it; `--yes` or piped input is simpler where the command takes it. The reader that both programs share is the new experimental entry point `@omega/agent-harness/pasted-input`.
