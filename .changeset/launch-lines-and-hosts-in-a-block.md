---
"@omega/cli": patch
---

Changed: `omega chat --permission-profile <name>` also refuses to start when your own profile lists its hosts inside a `sandbox` or `network` block, or under `hosts`, `domains` or `allowHosts`, and the chat would reach other hosts. An entry without a valid `mode` no longer stops the start when the profile that is used instead has all of its limits.

Upgrade: if a start now ends with exit code 2, write the network as `sandboxNetwork` and the hosts as `egressAllowlist`, as the message says, or leave `--permission-profile` out to start without the profile.

Fixed: what `omega chat` says at its start stands on lines of its own, and in the full screen it stands there once. When the sandbox refuses the network, the full screen also says what to use instead. When you trust a folder in the same start, the line about the network is about the profile that is used. `omega chat --demo` opens whatever the sandbox network is.
