---
"@omega/agent-server": patch
---

Fixed: restore persisted A2A push notification watchers automatically at front-server startup with fail-closed per-principal authorization, refusing scopes whose metadata is missing or invalid, whose policy denies or scopes the caller, or whose token-mode principal is no longer valid under project authentication.
