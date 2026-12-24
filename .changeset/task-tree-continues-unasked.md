---
"@omega/cli": patch
---

Fixed: the full-screen chat no longer asks about a task tree you asked for. A request written without capitals counts as asking again when the sentence before it says that something has not worked. After any other sentence with a "not" in it, such as one that tells Omega what not to do, such a request still gets a card. Omega's own prompt to continue a task tree when a background lane finishes counts too: it covers the one drive it names, for a tree this chat started. A tree that came back with a resumed session, and any other call, still ask. So a scheduled continuation of a tree from before a restart, such as one for an update, waits for an answer; 1.9.0 ran it.
