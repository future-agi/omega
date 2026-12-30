---
"@omega/studio": minor
"@omega/agent-server": minor
---

Changed: under `omega serve` and in Studio, a second message on a thread knows the first: an agent and a LangGraph graph get the earlier turns of the thread. An app that is exported as an object now asks a person for a tool call that needs approval, in Studio and in Slack, Telegram, Teams, WhatsApp and Gmail; before, only an app exported as a function did, and the call was refused. An app with an `approveTool` of its own keeps it.

A person's answer to such a question is taken while the server is at its limit of runs, so a full server that waits for answers goes on. Each failed run leaves one line in the server's log, without its reason.

Fixed: a run of thousands of steps stores what is new in each checkpoint instead of the whole one, and a worker sends it that way.

Upgrade: when nobody should be asked, give the app an `approveTool` that refuses. An app whose runtime is frozen now fails to load with a line that says so, because nobody could be asked.
