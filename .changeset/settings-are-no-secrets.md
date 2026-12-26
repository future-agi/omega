---
"@omega/cli": patch
---

Fixed: with `LANGSMITH_TRACING=true` in the shell, a LangGraph client got the text "[redacted]" in place of every `true` in the answer and the state of a Python LangGraph thread, and in place of a project's name when `LANGSMITH_PROJECT` held it. Omega took every variable that an agent gets for a secret. Now `true`, `false`, numbers and `null` in a state are never replaced, and the settings of the model providers and of LangSmith that Omega knows, such as `LANGSMITH_PROJECT` or `OPENAI_BASE_URL`, are ordinary words of an answer; of an address among them only a password, a key and what its query says are hidden. Every other variable stays hidden whole, as before.
