---
"@omega/cli": patch
---

Changed: an answer counts only for the question it was given to, also when it is sent twice, by a double click or by a client that tries again. On a LangGraph thread, an answer by an interrupt id that does not wait any more, such as a second `command={"resume": {"<interrupt id>": "yes"}}`, is refused with 409, "This question has been answered already; another one waits", nothing runs, and the run keeps waiting. The same holds for an Omega workflow's own waits when they are answered through a thread run's `command`, and for `input.respond` on the event stream, which answers `no_such_interrupt`. A plain answer without an id (`command={"resume": "yes"}`) names no question, so it answers the one that waits: send the interrupt id when a program may send an answer again.
