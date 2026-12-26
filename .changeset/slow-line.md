---
"@omega/cli": patch
---

Fixed: On a slow line, such as a remote connection, the full-screen chat no longer queues frames faster than the terminal takes them. Keys and the end of the chat had to wait until all of them had gone out. The way out also waits up to a moment for the last frame, which could land on the shell's screen after `/exit` with `--fullscreen`. When the terminal takes no output at all, a stopped chat ends only once the line is back or its terminal closes, as before: ending sooner would leave the shell on the chat's screen.
