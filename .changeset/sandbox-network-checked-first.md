---
"@omega/cli": patch
---

Changed: `omega chat` no longer starts when `OMEGA_SANDBOX_NETWORK` has a value it does not know, such as `nonee`. Such a value used to mean a full network, without a word. `on`, `true`, `unrestricted` and similar words still mean a full network, now with a line that says so. An unknown value also gets one line, and the chat starts, when a flag, the profile or the managed settings set the network. A network and a list of hosts that do not go together, such as `--sandbox-network allowlist` without hosts, still end the start with exit code 1. That now happens before an MCP server starts, so the command no longer hangs, and the message names a way out. A mistake in the managed settings that stops nothing, such as an unknown network, is said in one line.

Upgrade: if a start now ends with exit code 2 because of `OMEGA_SANDBOX_NETWORK`, set it to `full`, `allowlist` or `off`, or unset it.
