---
"@omega/cli": patch
---

Fixed: in full access (`omega chat --dangerously-allow-all-tools`, `--yolo` or `/mode full-access`), a page that `web_fetch` or `web_fetch_many` read is saved without asking. The save under `.omega-artifacts/web-fetch/` opened its own approval card, so a turn with nobody at the keyboard waited on it for as long as the chat was open. With `-p`, `--json` or piped input there was no card, and the page was not saved; now it is.

The save still asks in every other mode, and in full access when an admin `tools.ask` or `tools.deny` rule, or one in the permission profile, names `web_fetch`, `web_fetch_many` or `file_write`.
