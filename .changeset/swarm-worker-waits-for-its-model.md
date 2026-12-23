---
"@omega/agent-server": minor
"@omega/cli": minor
---

Fixed: an `omega worker --swarm` that cannot reach its model gives its members back to the hub instead of failing them. That covers a connection that is refused or reset, a refused key, no credit, a rate limit and a gateway that is down. The member uses none of its runs, and another worker may take it at once. With no other worker it waits until the model answers or the run's time limit is reached; the run then names the model's error. The worker says so once, tries its model again with one member after a wait that grows from 1 second to 60, and goes on by itself when the model answers. When the key, the credit or the model name is refused and no other worker that could run the member is there for 30 seconds, the member fails with the model's error, so a run does not wait for its time limit. A member that the model alone does not answer, while it answers others, still fails with the model's error; when it is the last one left, after about two minutes.
