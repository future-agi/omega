---
"@omega/cli": patch
---

Crash reports no longer send several kinds of local folder and file names that used to slip through:
- the folders after the home or workspace directory (`<home>\Desktop\<project>\…`), including the rest of a Windows user name with a space;
- Windows paths on any drive (`D:\work\…`, `C:/…`);
- UNC paths (`\\server\share\…`).

Folder names with spaces, bracket groups (`New folder (2)`, `Dropbox (Team Name)`) or non-ASCII letters inside those paths are removed too. They now read `<path>`, `<home>/<path>` or `<workspace>/<path>`, keeping any line and column. A path under a `node_modules` or `packages` folder keeps that tail (`<repo>/node_modules/…`), as before. The raw message and stack are capped at 64 KB before scrubbing.
