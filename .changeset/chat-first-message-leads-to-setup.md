---
"@omega/cli": patch
---

Fixed: the first message you type in `omega chat` with no model connected is now kept, leads into setup, and is sent by itself once a model is connected. The full screen opens the login menu, and `--no-tui` runs `omega setup` and then starts the chat again with your message. Before, the full screen kept the message until you typed `/continue`, and `--no-tui` answered it with the offline echo. The echo you ask for with `--backend echo` now says after each answer at a terminal that it is an offline demo. Piped input, a prompt argument, `--json`, a CI run and `--no-onboarding` behave as before, and a script still gets the bare `Echo: <text>`.
