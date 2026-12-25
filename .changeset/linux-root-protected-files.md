---
"@omega/core": patch
---

Fixed: on Linux, when root starts a sandbox command in a project below a folder that root cannot enter inside the sandbox, the project's protected files, such as `.env`, are read-only on systems without Landlock too. The command is refused if such a file lies too deep to be made read-only, or if a socket of the host next to or above the project cannot be hidden. A command in a project whose folder name ends with a line break always runs in that project now.
