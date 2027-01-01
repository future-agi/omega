---
"@omega/agent-server": minor
---

Added: `toolPolicy` of the ACP backend lets a host decide about each tool call of the editor's agent: allow it, ask in the editor, or refuse it with a reason. The question in the editor carries the diff or the whole command and the files it touches. The mode of the session decides what its tools may change, also in a chat that is opened again. Full access holds only for the session in which it was chosen: opened again, such a chat is in the mode Agent.
