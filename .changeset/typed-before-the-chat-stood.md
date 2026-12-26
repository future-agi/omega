---
"@omega/cli": patch
---

Fixed: the full-screen chat says it when lines that you typed were not sent. While it starts, or on a busy computer, a message, its Enter and your next words can reach Omega in one piece. It cannot tell that from pasted lines, so it sends nothing, and until now it did not say so. Now it says: "Not sent yet. Enter sends all of it."
