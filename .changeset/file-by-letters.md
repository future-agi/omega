---
"@omega/cli": patch
---

Fixed: `@` in the full-screen chat finds a file by any part of its path: `@cart` offers `src/cart.js`, and `@livecont` offers `live-controller.ts`. Until now only the beginning of a path counted, so you had to know the folder. Files whose name fits best stand first, and those of the open folder before all others. In a git repository the whole project is searched, without the files it ignores; elsewhere up to 50,000 files and folders, for three seconds at the most. Links are not offered and not followed. When there is no such file, the row below the input says so.
