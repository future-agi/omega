---
"@omega/cli": patch
---

Fixed: `omega sessions import --home` also takes the tool's own folder (`.codex`, `.claude`) or the sessions folder in it, where it found nothing before. A `--home` folder that does not exist is named on stderr.
