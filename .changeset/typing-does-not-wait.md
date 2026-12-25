---
"@omega/cli": patch
---

Fixed: a key press no longer waits until Omega has asked the disk whether your saved keys changed. Omega still hides saved keys in everything it shows. It waits for the disk only when a text shows something new that looks like a key, and for all other text it looks beside the writing, at most once a second. A key that you save in another window is hidden here too, after such a look.
