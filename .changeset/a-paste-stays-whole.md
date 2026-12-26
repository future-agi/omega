---
"@omega/cli": patch
---

Fixed: what you paste arrives whole, also over a slow line. Before, a text that came in slowly could be sent in halves. Now the chat waits for the end of a paste and takes it in one go. When that takes a while, the screen says so, and Esc takes what is there. If nothing more comes for five seconds, the chat takes what is there too. On a page that has no field for text (what Omega may do, all steps, running work, the team), a paste is kept for your message; until now it was gone without a word.
