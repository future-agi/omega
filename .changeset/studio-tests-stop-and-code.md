---
"@omega/cli": patch
---

Fixed: Omega Studio's Tests, model choices and turn menu.

- A test run that goes on has "Stop this test run", is marked "running" in the list, and says before the start how many runs it is. Before, it ran, and cost, to its last test.
- An agent without tests offers "Tests…" too, and its first ones can be imported or written there. Before, one answer had to be kept as a test first. They are kept in a file with the agent's name and stay with it. A file of tests that names no agent is listed apart, and is run with an agent only after somebody says that it is for that one.
- "Copy as code" is in the ⋯ of an agent's and a workflow's turn. Before, only task trees and societies had it. It names the model that was chosen for that run.
- Reasoning effort can be chosen for Claude 4.6 and newer and for Gemini 2.5 and newer (not Gemini 3 Pro), not only for OpenAI's models. An assistant's own model decides whether it is offered, and a helper on a model that takes no effort is asked without one.
- The Prompt Playground says what its maxTokens field does: the model is not told, and the length of the answer is only compared with it.
