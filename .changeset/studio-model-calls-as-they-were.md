---
"@omega/cli": patch
---

Fixed: what Omega Studio shows of a model call and of a turn.

- Reasoning effort is not offered for OpenAI models that take none (GPT-3.5, GPT-4, GPT-4o, GPT-4.1, GPT-4.5 and GPT-5's chat model). The choice stays after a reload, and Chat and Graph share it. A message sent from Graph carries it too.
- The parts of a reasoning summary are paragraphs, with their headings drawn as headings.
- The prompt of the first model call of a chat turn is the conversation that the model got. It was shown as one block of JSON.
- "Find in this turn" finds the words of an answer, a result and an error, not only names and arguments.
- Where the installed package cannot build the drawn components of a LangGraph project, the page says that. It said that your file did not build.
- "Copy as code" says where the value of OMEGA_TOKEN is and what to install.
