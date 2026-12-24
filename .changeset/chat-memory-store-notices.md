---
"@omega/cli": patch
---

Fixed: in the full-screen chat, a memory write that fails, for example over an unreadable or corrupt `chat-memory.json`, shows a notice once per session instead of failing silently, and a memory store warning shows as a notice instead of being printed over the screen.
