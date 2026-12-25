---
"@omega/cli": patch
---

Fixed: Omega Studio's Tests, model choices and turn menu.

- A test run that goes on has "Stop this test run". Before, it ran, and cost, to its last test.
- An agent without tests offers "Tests…" too, and its first ones can be imported or written there. Before, one answer had to be kept as a test first.
- "Copy as code" is in the ⋯ of an agent's and a workflow's turn. Before, only task trees and societies had it.
- Reasoning effort can be chosen for Claude 4.6 and newer and for Gemini 2.5 and newer (not Gemini 3 Pro), not only for OpenAI's models.
- The Prompt Playground says what its maxTokens field does: the model is not told, and the length of the answer is only compared with it.
