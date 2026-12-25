---
"@omega/cli": patch
---

Fixed: `omega login digitalocean --oauth` over ssh or in a container no longer waits for a browser on the remote machine. It shows the address to open on any computer and asks, with hidden input, for the address the browser ended on, as the other providers do. A forwarded port still finishes the sign-in by itself.
