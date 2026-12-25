---
"@omega/browser-tools-provider": patch
---

Fixed: when a person drives the agent's browser, Enter sends a form or begins a new line, and Ctrl+A, Ctrl+C, Ctrl+X, Ctrl+V, Ctrl+Z and Shift+Ctrl+Z do what they do in any browser. Enter was sent without its text and letters without their key code, so the page did nothing with them. Cmd on a Mac works as Ctrl where the browser runs on Linux or Windows. Copy and cut use the clipboard of the machine the browser runs on, and an app that sends Enter with its text already still gets one key press.
