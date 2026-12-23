---
"@omega/cli": patch
---

Fixed: `omega chat --backend=openai` and `--model=<id>` work as `--backend openai` and `--model <id>` do. Chat accepted this form and then ignored it: the full-screen chat opened with the offline echo demo, and a one-line message was refused for want of a backend.
