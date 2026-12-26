---
"@omega/cli": patch
---

Fixed: Continue no longer goes past an edit of the state of a Python LangGraph thread that was made after its run was cut off. It is refused with HTTP 409 (`details.refusal` `state_edited_after_stop`), nothing runs, and the message names the way on: a run with `input: null` goes on from the edited state.
