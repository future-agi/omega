---
"@omega/cli": patch
---

Fixed: typing in the full-screen chat no longer waits for the disk. What you typed and did not send is saved a quarter of a second later, and at once when the chat ends. Until now each key waited until the text was saved, which made typing slow with Omega's home on a network drive.
