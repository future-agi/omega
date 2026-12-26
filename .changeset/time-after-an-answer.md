---
"@omega/cli": patch
---

Fixed: in Studio, the work a run does after a question was answered counts as the agent's time. When the answer came from a LangGraph client or through the run's own resume call, Studio showed that work as time spent waiting for you, while the run went on and often afterwards too. Runs made before this version are shown right as well.
