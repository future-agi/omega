---
"@omega/cli": patch
---

Fixed: Harden CLI login, setup, logout, and MCP token-store entry points: reject unknown login flags before touching credentials, support positional vendor names in `omega setup`/`omega connect`, route `omega logout <vendor>` (for example `omega logout openai`) at a terminal through vendor credential removal while preserving `omega logout gateway` and `omega logout --yes`, make `omega auth logout --all` clear credentials across all local stores (`connect.json`, `providers.json`, `auth.json`, and gateway sessions) while rejecting unknown flags alongside `--all`, make `omega auth logout` without a vendor list stored credentials and exit 2 in a terminal while keeping non-interactive removal of `anthropic` with a stderr deprecation warning, exit 1 on `omega logout <vendor>` when `connect.json` is damaged, accept `--json` and warn on unrecognized trailing logout flags, update stored-key setup/status wording for unverified keys and unreadable stores without printing key bytes, support `--key-stdin` with hidden TTY prompts, avoid echoing key-like input at interactive choice and custom provider-id prompts, add a custom OpenAI-compatible option to guided login, and repair owner-owned `OMEGA_HOME` permissions only when the MCP token store file is absent.

Changed: at a terminal, `omega logout <vendor>`, for example `omega logout openai`, removes that vendor's stored key. It used to ignore the name and sign out of the gateway. In a script it removes nothing and exits 2. `omega logout` without a name still signs out of the gateway, with the same `--json` answer.

Upgrade: a script that ran `omega logout <name>` to sign out of the gateway needs `omega logout` or `omega logout gateway`.
