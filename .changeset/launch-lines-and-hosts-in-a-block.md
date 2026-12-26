---
"@omega/cli": patch
---

Changed: `omega chat --permission-profile <name>` also refuses to start when your own profile lists its hosts inside a `sandbox` or `network` block, or under `hosts`, `domains` or `allowHosts`, unless its `egressAllowlist` or a flag has the hosts already. An entry without a valid `mode` stops the start only when the profile that is used instead lacks one of its limits. That includes a list of hosts without a network.

Upgrade: if a start now ends with exit code 2, write the network as `sandboxNetwork` and the hosts as `egressAllowlist`, as the message says, or leave `--permission-profile` out to start without the profile.

Fixed: what `omega chat` says at its start stands on lines of its own, and in the full screen it stands there once. A refusal, too, is printed once on a terminal. When the sandbox refuses the network, the full screen also says what to use instead. When you trust a folder in the same start, the line about the network is about the profile that is used. `omega chat --demo` opens whatever the sandbox network is.
