---
"@omega/cli": patch
---

Fixed: a line chat (`omega chat --no-tui`) no longer changes to another provider or key without a word when its saved key or sign-in is removed while it runs, for example with `omega auth logout anthropic` in another window. At a terminal your message is not sent, and the chat says how to sign in again or choose another model, as the full-screen chat does. A script goes on as before, and one line on stderr says who answers now and which key pays.

Upgrade: at a terminal, choose the next model yourself after such a sign-out, with `/model <provider>/<model>`, also under `--model auto`.
