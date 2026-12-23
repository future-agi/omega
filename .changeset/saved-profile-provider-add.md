---
"@omega/cli": patch
---

Fixed: after `omega profiles use work`, `omega provider add` saves the account in the home of the profile "work", as `omega login` does. Before, it saved it in `~/.omega`, where a chat of the profile reads only what the profile does not have. One line on stderr names the home. `omega provider list` shows the accounts of both homes and marks the profile's own account as the default when it has one. As before, a key from `omega login` or a key file in the same home is used before an added account. `edit`, `rotate`, `remove` and `default` change an account in the home it is in, and say so when that is `~/.omega`. `default` changes nothing and exits 1 for an account in `~/.omega` when the profile has a key of its own for that provider, because the profile's chats use that key.

Upgrade: accounts that an earlier version saved in `~/.omega` stay there. When no profile is saved, or `OMEGA_PROFILE` or `OMEGA_PROVIDERS_FILE` is set, nothing changes. A custom endpoint added with `--openai-compatible` is still saved in `~/.omega`.
