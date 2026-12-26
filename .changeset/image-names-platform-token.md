---
"@omega/agent-server": minor
"@omega/studio": patch
"@omega/cli": minor
---

Added: a served image says by itself that its server reads `OMEGA_SERVE_PLATFORM_TOKEN_DIGEST`, so a platform can check it before it starts a container instead of comparing versions. The label `org.omega.runtime.capabilities` is a comma-separated list of fixed words and holds `platform-token-digest`. The runtime image that `omega deploy` builds sets it, the project images built from it inherit it, and `docker/agent-server.Dockerfile` and `docker/studio.Dockerfile` set it too. An image built on a project's own `bridge.image` has no such label. Every running `omega serve` lists the same word in `capabilities` of `GET /studio/v1/info`, which needs a token or the project's own sign-in. Neither says whether the variable is set, and `GET /health` answers as before.

Upgrade: a runtime image built earlier has no such label. Build it again with `--rebuild-runtime`, and then the project image.
