---
"@omega/studio-ui": patch
---

Fixed: when a LangGraph run in Python ends, Studio's map keeps what each step did. All steps went back to "Not run" the moment the run ended, also after a reload, although **Timing** still knew them. Now each step stays Done, Failed, Waiting for you or Cancelled, with its time and how often it ran, and the turn counts the graph's steps in place of "1 step". A click on a step shows what it was given and what it returned, or says that this was not kept. What you sent stands under **You**.

A turn of an agent that runs in another framework's process says "model calls not counted". It said "did not call a model", which Studio cannot know there.
