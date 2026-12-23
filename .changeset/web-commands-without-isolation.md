---
"@omega/cli": patch
---

Changed: `omega web` refuses every command on a host that gives the shell no filesystem isolation, as `omega chat` asks before every command there. That is Windows, and Linux without user namespaces, as on a stock Ubuntu 24.04. The refusal and one line at start say why and what to do. Hosts with isolation, and `--confine-shell off`, work as before.

Upgrade: on such a host, run commands from `omega chat`, which asks first, or start `omega web` with `--confine-shell off` (or `OMEGA_SHELL_CONFINEMENT=off`) to let low-risk commands run without isolation, as before. `omega doctor sandbox` says what the host is missing.
