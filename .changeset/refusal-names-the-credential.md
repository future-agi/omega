---
"@omega/agent-server": patch
"@omega/studio": patch
"@omega/cli": patch
---

Added: when an agent server or `omega dev` refuses a request because of a missing or wrong credential (HTTP 401), its answer names the credential that it takes in `error.details.expects`: `serve_token` is the server's own bearer token, `project_identity` a user credential for the project's own sign-in. The server of `omega dev` says `studio_key`, the key in the link it prints. A program no longer has to read the message to tell the two apart. The status, `code`, message and challenge stay as they are, and an expired token is still answered like any other wrong one.
