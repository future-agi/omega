---
"@omega/cli": patch
---

Fixed: a LangGraph run that waits for an answer can be answered after its LangGraph packages, or Omega, change to a tested combination. The answer was refused with "ran a graph no entry of this project declares any more", although the graph was the same. With a tested combination, an answer to a question that the thread no longer holds is refused, and nothing runs. A run that waits at a compiled breakpoint is still refused then, and has to be started again: Omega cannot show that the thread is still at it. If you go back to an older Omega while such a run waits, install `langgraph==1.2.23 langgraph-checkpoint==4.3.2 langgraph-checkpoint-sqlite==3.1.3` there; with newer releases it refuses the answer. Continue also says now when it could not read a graph's checkpoints; it said the run had "stopped before its first checkpoint".
