---
"@omega/cli": patch
---

Changed: `omega chat --permission-profile <name>` no longer starts when a mistake in your own `permission-profiles.json` would lose one of these limits of the profile. Such a limit used to be skipped without a word, and the chat ran without it.

- `deny` or `ask` that is not a list of tool names, is misspelt (`denny`), has another word (`block`, `disabledTools`, `only`), or stands outside `tools`
- a tool set to `"deny"`, `"ask"` or `false` inside `tools`
- a network or host limit with a wrong value or another name, such as `"network": "off"` instead of `"sandboxNetwork": "off"`
- `"confineShell": "required"`, which a profile does not read
- an entry with such a limit and no valid `mode`

The message names the file, the mistake and what to write. Every other key that is not read gets one line, and the chat starts. So does a mistake in a limit that the start has from elsewhere, such as a wrong network next to `--sandbox-network off`. For a list under a word that may or may not mean a limit, such as `"servers"` inside `tools`, that line says that the list is not in force. A limit that a mistake in a project's `.omega/permission-profiles.json` loses does not stop the start: a line on standard error says which limit is not in force. The message for a profile name that does not exist no longer begins with `Blocked by managed settings`, and with `--json` it has no `blockedByManagedSettings`, unless the managed settings ask for that profile.

Upgrade: if a start with `--permission-profile` now ends with exit code 2, correct the entry the message names, or leave `--permission-profile` out to start without the profile. `/permission-profile use <name>` refuses the same mistakes and keeps the current mode.
