---
"@omega/cli": patch
---

Fixed: with the LangGraph packages pip installs today (`langgraph` 1.3.6, `langgraph-checkpoint` 4.4.2, `langgraph-checkpoint-sqlite` 3.2.0), a program that uses a LangGraph client gets the question again when a graph pauses. Since `langgraph` 1.2.24, `runs.wait` and `threads.get_state` answered without it, a thread's history had one row, and editing or copying a thread was refused. Omega had not been tested with these releases and turned the features off without saying so. A run on a thread that a crash or a restart cut off can be continued with them too; one that was cut off before this upgrade has to be started again. With a LangGraph release Omega was not tested with, `omega dev` and `omega serve` now say at start which one it is, what does not work, and the `pip install` command that fixes it.
