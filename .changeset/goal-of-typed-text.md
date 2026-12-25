---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: in the full-screen chat, the goal line at the start of a conversation is now your message as it is sent, and stays the same in the whole conversation. After a command such as `/review`, it is the text that the command sends. Before, the first request repeated the remembered facts there, with more weight than they should have, and the start of the conversation changed at the second message, so a provider's prompt cache was missed once in every chat.
In code, a context manager's goal is `OmegaRuntimeRunOptions.goalInput` when the run is given one.
