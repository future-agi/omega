---
"@omega/cli": patch
---

Fixed: `"allowlist": ["claude-code/*"]` in the admin's model policy permits `--backend claude-code --model claude-code/sonnet`, as in 1.9.0.
