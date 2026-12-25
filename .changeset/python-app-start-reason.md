---
"@omega/cli": patch
"@omega/agent-server": patch
"@omega/studio-adapter-bridge": patch
---

Changed: when a project's Python web app does not start, `omega serve` says what kind of failure it was, for example a missing Python package, and which command shows the app's own error.
