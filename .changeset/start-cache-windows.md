---
"@omega/cli": patch
---

Changed: on Windows, `omega`, `omega chat` and `omega doctor` keep the compiled form of Omega's program in the folder `.omega-compile-cache` inside Omega's own install folder, when that lies in your user profile, where npm puts it. It has the access rights of the install folder, takes at most 64 MB, and an update replaces it with the program. Installed anywhere else, Omega starts as before. `NODE_DISABLE_COMPILE_CACHE=1` turns it off.
