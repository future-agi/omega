---
"@omega/agent-server": patch
---

Fixed: at the MCP address of `omega serve`, every tool offered the argument `model`, also for a workflow that has no agent or several and takes no model. An agent that filled it in got the error 502. Such a tool no longer offers `model`, and a call that names one is told to leave it out.
