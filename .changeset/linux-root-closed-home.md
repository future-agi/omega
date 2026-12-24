---
"@omega/core": patch
---

Security: on Linux, when root starts a sandbox command in a project below a folder that root cannot enter inside the sandbox, such as another user's home with mode 750, the command can no longer read a file that must stay hidden, such as `.npmrc`. If such a file lies beside, above or inside the project, the command is refused and the message names the file. That includes `~/.omega`: a command is refused too when the home folder in use and the project lie together below the closed folder.

Upgrade: where such a command is refused, or cannot write in the project, start Omega as the user the home folder belongs to, or move the project to a folder that root can enter. Known limit on Linux, as in 1.9.2: do not start Omega in `/tmp` itself. Commands there can see an empty folder and lose what they write, or they are refused. Start it in a folder of its own, such as `/tmp/work`.
