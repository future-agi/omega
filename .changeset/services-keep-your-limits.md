---
"@omega/cli": patch
---

Security: `omega gateway service install` now saves what limits Omega in your shell: your company's rules (`OMEGA_MANAGED_SETTINGS_PATH`, `OMEGA_MANAGED_POLICY_CACHE_PATH`), the confinement of commands, `OMEGA_LOCAL_ONLY` and the switches that turn something off. It names each one. Before, the bot started without them. A bot whose chat may not start, such as in local-only mode with a remote model, now says so at once instead of staying silent. The service file of `omega personal` keeps them too, on Linux, macOS and Windows. A bot that is installed already gets them when you run `omega gateway service install` again.
