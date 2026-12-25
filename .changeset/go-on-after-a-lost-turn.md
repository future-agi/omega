---
"@omega/cli": patch
---

Fixed: after a turn that failed or that you stopped, "go on" no longer starts the work again. The model now reads which tools had run in that turn: each call with its arguments cut short and how it ended, at most about 2,000 characters, the newest first. This holds in the full screen, in line mode and for scripts, also when the chat is opened again. Before, the next request said only that the turn had failed, and after Esc not even that.
