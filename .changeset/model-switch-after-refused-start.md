---
"@omega/cli": patch
---

Fixed: after a refused start in the full-screen `omega chat`, `/model <provider> <model>` and the model picker start the session there on the chosen model and save the choice, and the line names the provider and model that run. When that start is refused too, the line says why. A provider you added whose id is also a name of one of Omega's own backends, such as `local` or `claude`, is not started there: the line says to add it with another `--id`.
