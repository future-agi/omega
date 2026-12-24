---
"@omega/cli": patch
---

Fixed: when a saved sign-in runs out, the chat renews it, and the vendor takes the old one no more. If the renewed one could not be saved, because the Omega home cannot be written, nothing was said, and the next start asked for a new sign-in. Now one line names the file and the reason, on stderr for a script and in the chat for the full screen. The chat goes on with the renewed sign-in, also after `/model` away and back, and saves it before a later request as soon as the folder can be written. A write of the saved keys that failed half-way, for example on a full disk, no longer leaves a file behind that stops every later one of that process. A sign-in that is still good is no longer renewed ahead of time while the folder cannot be written.
