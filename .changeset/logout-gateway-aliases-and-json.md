---
"@omega/cli": patch
---

Fixed: `omega logout future-agi` and `omega logout futureagi` sign out of the Future AGI Gateway again, as in 1.9.0, and keep every other login. `omega auth logout` now takes `future-agi` and `futureagi` too; it refused them as an unsupported vendor. With `--json`, `omega auth logout <vendor>` and `omega auth logout --all` print one JSON object with at least `ok` and `loggedOut`; after a removal it also has `revokedRemote` and `removedLocal`. The exit codes are the same with and without `--json`, except for `omega auth logout --claude-token`, which does not take `--json`: it exits 1 and removes nothing.

Upgrade: at a terminal, `omega logout --all` now deletes every stored vendor key and sign-in as well as the gateway login, without asking, and `omega logout <vendor>`, such as `omega logout openai`, removes only that vendor's credential and leaves the gateway login. In 1.9.0 both signed out of the gateway only. In a script, with `--json` and when `CI` is set, both now stop with exit code 2 and remove nothing. That is also new for a script written for 1.9.3, where `omega logout <vendor>` without `--json` removed the credential. A script that signs out of the gateway should run `omega logout` or `omega logout gateway`; one that removes keys should run `omega auth logout <vendor>` or `omega auth logout --all`.
