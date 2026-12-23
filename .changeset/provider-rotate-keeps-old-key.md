---
"@omega/cli": patch
---

Changed: `omega provider rotate` keeps the old key and exits 1 whenever the provider answers 400 or 403 and calls the new key wrong, for example disabled or revoked. Before, it did that for a 401 and for a few fixed sentences such as "API key not valid", and saved the key for the others. `--allow-unverified` saves a key that the provider rejects. When the key could not be checked (no connection, `OMEGA_OFFLINE=1`, 429, a 5xx, or a provider Omega has no check for), it is saved with exit status 0 as before, and one more line, on stderr, says that it was not checked.

Fixed: `omega provider rotate` refuses a key with a line break or another character that cannot be sent. Before, it saved such a key as "not checked". The flags can stand before the account.

Upgrade: in a script, exit status 1 of `omega provider rotate` now also means any 400 or 403 that calls the new key wrong. The old key is still in use then. Correct the new key, or add `--allow-unverified`.
