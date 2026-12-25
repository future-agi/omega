---
"@omega/studio-ui": patch
---

Fixed: one lost request for the code of **Projects**, **Help**, the caller's details behind `omega serve`, the list of chats on Home or **Switch to a real model** no longer replaces the whole of Studio with its error screen. Studio says so in its place, tries again by itself, and then offers **Try again**, 44 pixels high on a touch screen. **Help** opened while the server is stopped says that it did not load, and the page behind it stays.
