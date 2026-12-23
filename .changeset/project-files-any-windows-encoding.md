---
"@omega/cli": patch
"@omega/studio": patch
"@omega/agent-server": patch
---

Fixed: `omega dev`, `omega serve` and `omega deploy` read a project whose files were saved by Windows PowerShell or Notepad with a byte order mark or as UTF-16: `omega.agent.json`, `omega.capabilities.json`, `omega.studio.json`, `langgraph.json`, your price file and the project's `.env`. Before, the agent did not load, or Studio did not start, with "not valid JSON: JSON Unexpected character". A real mistake in `omega.studio.json` or an agent file is now always shown with its line and column.
