---
"@omega/cli": patch
---

Changed: when a provider does not answer, the full-screen chat no longer goes on with another company's key by itself. It tries again as before, then keeps your message and asks: wait and try again, go on with another provider that is connected, with who pays for it, or not now. One more choice lets a provider with a key take over whenever this happens in this chat. A change between two models of one account needs no question, and with `--model auto` the choice of the provider stays with Omega.

Upgrade: to let the full-screen chat go on with another configured key without a question, as before, set `OMEGA_ALLOW_REMOTE_FAILOVER=1`, or name the order in `OMEGA_BENCH_FAILOVER`. `omega gateway`, where nobody can answer, still goes on by itself between providers; its log now names the one that answered.
