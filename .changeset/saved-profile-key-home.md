---
"@omega/cli": patch
---

Fixed: after `omega profiles use work`, a chat in the full screen looks for the key of its model in the home of the profile "work" before every message, as it does at its start. A chat whose key is saved only there answers again. When that key is replaced, the chat goes on with the new one, and when it is removed, the chat stops and says so.

Changed: with a profile saved by `omega profiles use`, `omega chat --model openai/...` uses the key of that profile first, with and without the full screen, as `--backend openai` does. When the profile has no key for the provider, the one in `~/.omega` answers as before.

Upgrade: if you saved a profile, have a key for the same provider in it and in `~/.omega`, and name the model as `openai/...`, the chat now uses the key of the profile. To use the key in `~/.omega`, put `OMEGA_PROFILE=default` before the command, or go back to it with `omega profiles use default`.
