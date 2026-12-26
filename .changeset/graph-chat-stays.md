---
"@omega/cli": patch
"@omega/studio": patch
---

Fixed: the chat of a LangGraph agent in Studio stays while the agent works. It gave way to the Graph page at every message, came back at its top, and after a failed answer it was gone, with the message you had just written. Now it shows the messages before, your message and how it stands: working, waiting for your answer, or why it failed, with the message box below. The newest message is in view when the chat opens and when one is added.
