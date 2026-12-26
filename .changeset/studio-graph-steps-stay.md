---
"@omega/studio-ui": patch
---

Fixed: when a LangGraph run in Python ends, Studio's map keeps what each step did. All steps went back to "Not run" the moment the run ended, also after a reload, although **Timing** still knew them. Now each step stays Done, Failed, Waiting for you or Cancelled, a run that failed names the step that failed and its error also when others were still running, with its time and how often it ran, and the turn counts the graph's steps in place of "1 step". Each pass of a loop, and each run of a step that LangGraph sent out several times at once, has its own row in the turn. A click on it shows what that run was given and what it returned, or says that a value was not kept and why: it was too long, or content capture is off. What you sent stands under **You**.

A turn of an agent that runs in another framework's process says "model calls not counted". It said "did not call a model", which Studio cannot know there.
