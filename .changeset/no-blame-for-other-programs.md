---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: in a chat that was started in your home folder, a command no longer fails because another program changed a protected file while it ran, for example a sign-in that was renewed in `~/.aws`. Where the system itself keeps commands from writing to such a file (macOS, and Linux where Omega can hide files from a command), the result now stands and one line names what changed. On other systems the command can have changed the file itself, so it still fails there, and the error now says that the file changed while the command ran, by the command or another program. The lines about protected folders are shorter too, so that a terminal of 80 columns shows them.
