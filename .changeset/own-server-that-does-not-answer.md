---
"@omega/cli": patch
---

Fixed: when a server of your own does not answer, such as the one in `ANTHROPIC_BASE_URL` or a provider that you added, the full-screen chat no longer goes on with another provider by itself. That one would have read your messages and charged its own key. The chat says that the server does not answer, keeps your message, and asks: wait and try again, go on with another provider that is connected, with who pays for it, or not now. Nothing goes to anybody else before you choose. In `omega gateway`, where nobody can answer, the turn ends and the log says why. With `--model auto` Omega still chooses the provider of each message. `OMEGA_ALLOW_REMOTE_FAILOVER=1` brings the old way back.
