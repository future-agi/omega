---
"@omega/cli": patch
---

Fixed: a project's `"telemetry": false` setting in `.omega/chat.config.json` now also applies to crash reports and to the events of the `omega` command itself, also when the project is named with `--workspace`. A settings file that is there but cannot be read, in the project or in `~/.omega`, now counts as off, and so does a `telemetry` value other than `true`. `omega telemetry status` says so. Studio, the server behind `omega serve` and the TypeScript SDK do not follow the project's setting or treat an unreadable file as off yet; turn their events off with `omega telemetry off` or `OMEGA_TELEMETRY=0`.
