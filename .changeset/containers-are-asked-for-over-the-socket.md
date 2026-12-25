---
"@omega/core": patch
---

Changed: the end of a container workspace no longer starts the container CLI to prove that no container is left, where the daemon is named by a unix socket (`DOCKER_HOST`, or `OMEGA_CONTAINER_SANDBOX_DOCKER_HOST`). It asks that daemon the same question over the socket. When the daemon does not answer in full, and with every other runtime, context or remote daemon, the CLI is asked as before.
