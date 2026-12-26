---
"@omega/cli": patch
"@omega/studio": patch
"@omega/studio-ui": patch
"@omega/studio-adapter-omega-agents": patch
---

Fixed: An Omega agent's own question (`ask` tools with `durableApprovals: true`) can be answered in Omega Studio. The page offered only **Approve** and **Reject** there, and either one ended the chat: the run could not be read, cancelled or answered any more. Now Chat says that the agent asks, the page shows the question with a field for its answer, and the agent goes on with it. A call of the same request keeps its checkbox beside the question. Through the API, send `{ "decision": "approve", "answer": { "<callId>": … } }`. Any other decision on a question is refused before the run is taken, so the question still waits. Studio keeps that a question was answered, not the answer.
