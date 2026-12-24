---
"@omega/cli": patch
---

Changed: `omega logout <word>` with a word that names neither the Future AGI Gateway nor a vendor now stops with exit code 2 and signs out of nothing. 1.9.0 did not read the word and signed out of the gateway, also when another sign-in was meant. `omega logout`, `omega logout gateway` and `omega logout future-agi` sign out of the gateway as before.

Fixed: `omega setup <word>` goes on without a word it cannot use, with exit code 0 as in 1.9.0, and says on stderr that the word was not used. At a terminal, `omega setup openai` sets up that vendor. An option that logout does not have, with a word after it (`omega logout --spec file.json`), is passed over as in 1.9.0, with a line on stderr.

Upgrade: a script that runs `omega logout <word>` to sign out of the gateway should run `omega logout`. To remove one vendor's key, a script runs `omega auth logout <vendor>`, for example `omega auth logout openai`.
