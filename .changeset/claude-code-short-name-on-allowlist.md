---
"@omega/cli": patch
---

Fixed: `"allowlist": ["sonnet"]` in the admin's model policy permits `omega chat --backend claude-code --model sonnet`, as in 1.9.0. A denylist rule for the short name or for the model it stands for refuses it.
