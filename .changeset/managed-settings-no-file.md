---
"@omega/cli": minor
---

Changed: on Linux and macOS, a folder, a pipe or anything else that is no file and that root owns, in place of the managed settings file, now locks Omega down, as a file that cannot be read does. Before, Omega took it for no managed settings at all. This also holds for a path named by `OMEGA_MANAGED_SETTINGS_PATH` or `OMEGA_MANAGED_POLICY_CACHE_PATH`. The message names the path, what stands there and what to do, also in scripts. Commands that call a model, and `/model` in an open chat, say this too when the settings file cannot be read. A folder or a pipe that another user owns locks nothing, as before, and a link to a regular file works as before. `/dev/null` in its place, as a link or as a container mount, still means that there are no managed settings.

Upgrade: if Omega now says that managed settings failed closed, look at the path in the message. Put the settings file there, or remove the folder or the pipe if you want no managed settings. Container tools often make an empty folder when the file to mount is missing, so check that the file exists on the host.
