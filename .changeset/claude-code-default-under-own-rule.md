---
"@omega/cli": patch
---

Fixed: `omega chat --backend claude-code` without `--model` starts when the admin's allowlist has only a rule for Claude Code (`claude-code/*`). It was refused unless the model was typed with `claude-code/` in front.
