---
"@omega/cli": patch
---

Changed: the chat gathers a streaming answer into one update for each frame it draws. It prepared up to 60 updates a second while it draws at most 30 frames, so half of that work was never seen. Long and fast answers take less processor time, and frames come as often as before.
