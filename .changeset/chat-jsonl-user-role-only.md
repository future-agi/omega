---
"@omega/cli": patch
---

Changed: `omega chat --input-format jsonl` now says on stderr when a line has a `role` other than `user`, such as `assistant` or `system`: its text is sent as the user's own, as before. The line comes once per run, names the input line and shows how to write it. To go on from an earlier conversation, use `--session` or `--continue`.
