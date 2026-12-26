---
"@omega/cli": patch
---

Fixed: people who signed in with an earlier version get a working model again when the provider has ended Omega's old default. `omega login` and `omega setup` saved that default in your settings, so the new default never reached you and every message failed. Omega now uses the current default instead, says so in one line and takes the ended model out of your settings; `omega setup --provider <provider>` and a new `omega login` do the same. An old default that still works stays, and an interactive chat offers the new one once when it costs no more.

Changed: signing in and first-run setup no longer save Omega's default model, so a later version's default applies by itself. A model you picked with `/model`, `--model`, an `OMEGA_*_MODEL` variable or in a project's settings file is never replaced; if it is an ended default, the chat says so and names the current one. In `~/.omega/config.json` Omega cannot tell your own entry from the one a login saved, so an ended default there is replaced, with the same one line.

Upgrade: to keep one model whatever Omega's default is, pick it with `/model <model>` or name it with `--model`. An `OMEGA_*_MODEL` variable now applies after `omega login` too; the saved default used to hide it.
