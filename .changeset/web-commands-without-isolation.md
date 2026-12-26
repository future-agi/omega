---
"@omega/cli": patch
---

Changed: `omega web` refuses every command on Linux without user namespaces, as on a stock Ubuntu 24.04, because the shell has no mount namespace there and `omega chat` asks before every command. The refusal and one line at start say why and what to do. Other hosts, Windows among them, and `--confine-shell off` work as before: a low-risk command runs. On Windows, and on Linux without Landlock, a line that puts a folder of the project first in `PATH` is refused, as `omega chat` asks about it there.

Upgrade: on such a host, run commands from `omega chat`, which asks first, or start `omega web` with `--confine-shell off` (or `OMEGA_SHELL_CONFINEMENT=off`) to run low-risk commands as before, without the operating system's limits on the shell. `omega doctor sandbox` says what the host is missing.
