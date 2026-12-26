---
"@omega/cli": patch
---

Fixed: a new installation no longer gets an upgrade backup. The first setting Omega saved, for example the theme or a closed setup screen, had no version number, so the next start treated it as old data and copied it to `~/.omega/backups/`. New config files carry their version from the start. Data from an earlier version is still backed up before it changes.
