---
"@omega/cli": patch
---

Fixed: when the state of a Python LangGraph thread is edited while a run waits at a question (`update_state`, without a subgraph), the answer to that question is taken, as in LangGraph. The step that asked runs again with the edited state and gets the answer when it asks the same again; when the edit changed the words of the question, the new question waits for an answer of its own. Until now the answer was refused with HTTP 409.
