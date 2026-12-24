---
"@omega/cli": patch
---

Fixed: after `omega profiles use work`, `omega login` and `omega setup` save the key in the home of the profile "work", where the next chat or run reads it. Before, they saved it in `~/.omega` and said "Backend ready", and the next start went on with the old key of the profile or found none. At a terminal, `omega logout <provider>` deletes the key that a chat uses: the one of the profile, or the one in `~/.omega` when the profile has none. `omega logout --all` deletes the keys in both. `omega auth status` and `omega doctor` show the keys of the profile, and `omega provider check` checks the key that a chat sends. One line on stderr names the home.

Upgrade: with a saved profile, a provider whose key is only in `~/.omega` now counts as not connected in `omega auth status`, `omega setup` and `omega doctor`, because a chat that starts without `--model` does not use that key; a line on stderr says that it is there. Run `omega login <provider>` to save it for the profile, or `omega profiles use default` to go back to the keys in `~/.omega`. `omega provider add` still saves there. When no profile is saved, or `OMEGA_PROFILE` is set, nothing changes.
