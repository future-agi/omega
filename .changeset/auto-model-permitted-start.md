---
"@omega/cli": patch
---

Fixed: `--model auto` now also goes by the rules for login methods in the managed settings, not only by the list of providers. `omega chat --model auto` starts with the first saved provider whose sign-in or key they permit, or else with the first permitted key variable that you did not decline. When a key variable comes in because they permit none of the saved providers, a line says so. With a saved Future AGI sign-in that the settings forbid, the chat does not start. When these rules change while a chat runs, the automatic choice leaves what they no longer permit, also for a short question.
