---
"@omega/cli": patch
---

Fixed: `/trust` in `omega chat --no-tui` now says what Enter does in a folder that already has an answer: nothing changes, and the folder stays trusted or reduced as it was. Before, it said that the session runs reduced and that the next launch asks again, while a trusted folder stayed trusted. To run a trusted folder reduced, answer `d`.
