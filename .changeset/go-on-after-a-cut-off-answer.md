---
"@omega/cli": patch
---

Fixed: a run of a Python LangGraph graph that was cut off after an answer, for example by a restart of `omega serve` while the step still worked on it, can go on again. Continue reads in the graph's thread whether the answer was used. If not, it is sent once more and the step that asked starts again; if the step had ended, the graph goes on behind it. The same holds for a run that was cut off while one step had asked and a step beside it still worked: the question is asked again and can be answered. Until now such a run was stuck: Continue asked for an answer, and an answer was refused. Where the thread is already further than the run shows, both are refused as before and nothing is sent; a run with `input: null` goes on from there. A run that Ctrl+C or systemd cut off is no longer shown as failed.

Added: Studio says at Continue which step of a Python graph starts again, and that what it already did outside the graph can happen a second time.
