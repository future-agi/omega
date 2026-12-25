---
"@omega/cli": patch
---

Fixed: when a turn ends early behind a team of agents, for example because the model's provider is busy, what the team found stays in the conversation. "Go on" answers from it. Before, only "finished" stood there, and the same team was started and paid again. The same holds after Esc and after a chat that ended in the middle of a turn. A chat that is opened again shows one line in its place.

A task that a team has done before in the same chat gives back what was found then, instead of an empty result. And when a model starts the same team twice in one turn, it is asked once more for its answer: the sentence "run_task_tree already started for this turn" is no answer any more.
