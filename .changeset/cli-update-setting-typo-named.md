---
"@omega/cli": patch
---

Fixed: `omega update` names a release setting that it cannot use, and then asks no server and exits 1. That covers `OMEGA_RELEASE_BASE_URL` and `OMEGA_RELEASE_CHANNEL`, `releaseBaseUrl` and `releaseChannel` in `~/.omega/config.json`, and a config file that is not valid JSON. Before, it passed over such a value, so an update could come from another server or from the `stable` channel, or it said that no server was configured. Automatic updates stop at such a setting too, where they went on before, and `omega doctor` and the start of a chat in a terminal say so. A blank value still counts as not set, and a setting in the environment still replaces the one in the config.

Upgrade: if `omega update`, `omega doctor` or the start of a chat now names a setting, correct it or remove it, then run `omega update --check`. Until then, automatic updates stay off.
