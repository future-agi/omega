---
"@omega/cli": patch
---

Fixed: `omega serve` says in plain words why it could not listen, and which option to change, when its port is in use or kept by the system, or when the `--host` address is not one of this machine. Before, it printed the system's own line, such as `listen EADDRINUSE: address already in use 127.0.0.1:8080`. On Windows, `omega dev` moves on to the next free port when the system keeps its usual one, as it does when another program holds it. The error code and the exit code stay the same.
