---
"@omega/cli": patch
---

Fixed: `omega init -y` and `omega init --yes` work. They were refused as an unknown option, although `npm init -y` made them a habit. `omega init` asks no questions, so they change nothing: a folder that already holds its files is still refused without `--force`.
