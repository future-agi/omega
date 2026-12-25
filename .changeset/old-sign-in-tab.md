---
"@omega/cli": patch
---

Fixed: an old browser tab that comes back while a new sign-in waits no longer ends the new one with "possible CSRF; aborting". The old tab is turned away with a page that says so, nothing it carries is used, and the sign-in goes on waiting for its own tab. An old address pasted into a sign-in is named as such and asked for again.
