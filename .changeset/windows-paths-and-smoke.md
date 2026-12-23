---
"@omega/core": patch
"@omega/cli": patch
"@omega/studio": patch
"@omega/agent-server": patch
"@omega/bench": patch
---

Fixed: Windows-style relative paths now work in plugin launchers, deploy bridge checks, Studio TypeScript diagnostics and red-green evidence. Home-directory shortening now handles native Windows paths. The Windows CI job also exercises path handling, saved files and CLI startup with a local model stub.

Upgrade: no configuration changes are required. Existing command forms, output and saved-file formats remain compatible; plugin package names, URLs and flag values remain unchanged.
