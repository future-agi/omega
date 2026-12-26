---
"@omega/cli": patch
---

Changed: the commands that `omega chat` names to go on with a chat repeat the options of the start that protect it or set a limit, such as `--preaction-deny`, `--permission-profile`, `--sandbox-network` and `--max-budget-usd`, and the ones that say which folder, person and model it is. A sentence beside the command names what is not repeated: the address and key of a workspace server, and settings of the environment such as `OMEGA_PROFILE`. This holds for the last line of a chat, the message at a cost limit, a failed `omega chat -p` and the messages after a sign-in ended.
