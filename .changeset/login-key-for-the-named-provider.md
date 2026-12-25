---
"@omega/cli": patch
---

Fixed: `omega login` no longer sends a provider's key to the Future AGI AI Gateway when `--vendor` names the provider, or when the provider's name beside the key has a typing mistake. It signs in to the provider that `--vendor` names. An unknown name after `--vendor`, and another or a mistyped provider beside it, also after `--provider` or with `--gateway-url`, are refused before anything is sent or stored.

Upgrade: a command that names an unknown provider after `--vendor`, a mistyped one beside a key, or two different providers with `--vendor` now ends with exit code 2: leave out the name you do not mean. To sign in to the Gateway, name no provider. Without `--vendor`, a name that is close to no provider Omega knows still means the Gateway, as before.
