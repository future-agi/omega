---
"@omega/core": patch
---

Fixed: an app that uses GitHub Copilot with a Claude model and does not stream (`streaming: "off"`, or its own call of `generate()`) lost the tool calls of the model. Without streaming Copilot sends the words as the first of the `choices` and every tool call as one of its own, and only the first was read: the run ended with words such as "I'll look at both." and no tool ran. Now the calls of all choices belong to the one answer. It is the same for other servers that split an answer like this, such as LiteLLM. With several answers asked for by `n` in `extraBody` the first one counts, as before. The chat streams and was not affected.
