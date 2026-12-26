---
"@omega/cli": patch
---

Fixed: when an agent in the background wants to change a file outside its folder, Omega no longer asks you. It could not change the file after a yes either. The agent now hears why, and goes on.
