---
"@omega/core": patch
"@omega/agent-harness": patch
---

Fixed: an agent follows what a person writes on an approval. Before, the words of "Respond instead" reached the model only as the result of the call it had asked for, so it could ask for the same call again with the value the person had just corrected, or say that it was done. The result now says that the call did not run, and the words follow as a message of their own. When somebody other than the run's user answered, the result says that a reviewer did. Who it was stays in the record and does not go to the model. After a person changed a call, a note of Omega's own, `[Omega's note, typed by nobody]`, says what ran in place of what the agent had asked for. Both are said once, also when the run goes on after a restart. An answer counts for that one call only: where Omega asks for a confirmation before a write, it is no yes for another action, and it is not stored as something the user said.

Upgrade: a request after such a decision ends with one more `user` message. If a test of yours compares whole requests, or a scripted model answers by the last user message, update it.
