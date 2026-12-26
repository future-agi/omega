---
"@omega/cli": patch
---

Changed: when you start Omega in your home folder, in a folder above it, on the desktop, in the downloads folder, in a folder for temporary files or in a system folder, it no longer asks whether you trust the folder. It asks before it does more than read there, and one line says so. `/trust` still trusts such a folder, for that chat only. A yes that you saved there before stays, and `/trust` says how to take it back.

Fixed: after `/trust` the line at the bottom says at once whether the folder is trusted. It changed only with the next message.
