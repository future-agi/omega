---
"@omega/cli": patch
---

Fixed: in the full-screen chat and the chat gateway, an answer to an ordinary question ("how many?", "what is the difference between ...?") is final. It is no longer sent back to the model for a proof, no command is run only to print a number the answer already has, and an answer is never withheld or replaced by "unresolved". An answer is still checked when the message asks for a computed or checked result ("use code", "double-check it") or the chat config has `"answerChecks": true`; when the command for it is refused, fails or cannot run, the answer stays and one line says that it was not computed. Benchmark runs set `OMEGA_CHAT_ANSWER_CHECKS=on` and keep the checks as they were.
