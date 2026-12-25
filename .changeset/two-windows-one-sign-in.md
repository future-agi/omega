---
"@omega/cli": patch
---

Fixed: with two Omega windows open on one sign-in, the second one no longer stops with "Turn failed. Details withheld." when the token ends. The windows renew one at a time, and the others go on with the renewed token, without a restart. This holds for every provider that `omega login <vendor>` signs in to and whose token Omega renews, and for a code worker on the same account. A window that is open keeps the account it started with when you sign in to another one with this version, or when the tool whose sign-in Omega reuses changes accounts.
