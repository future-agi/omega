---
"@omega/cli": patch
---

Added: `/login` now lists detected ChatGPT (Codex), Anthropic Claude Code, and GitHub Copilot sign-ins as separate explicit-pick rows right below "Use an API key", offers a Claude Code check-and-reuse row on macOS when `claude` is on `PATH` without opening the Keychain before you pick it, announces a found local sign-in (or unchecked Claude Code CLI) on interactive `omega setup` and `omega login` while keeping bare Enter safe, and shows `found, not used yet` for file-backed local sign-ins in `omega auth status` and `omega provider list`.

Security: `omega setup` now checks managed login policy before storing any vendor API key, and headless `omega login --oauth` no longer switches to device-code flow when managed login policy allows only browser sign-in.
