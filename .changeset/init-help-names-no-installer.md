---
"@omega/cli": patch
---

Fixed: `omega init --help` no longer says that the project is ready for `pnpm install`. An installed Omega writes a project for npm, and one without packages when it is offline. The help now says that the command prints the steps that run the project.
