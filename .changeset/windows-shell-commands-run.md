---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on Windows, Omega's shell, search and find tools run when Git for Windows is installed. They run `bash`, which its installer does not put on PATH, so every command the model sent ended with "spawn bash ENOENT". Omega now finds that bash by itself, and says how to install it when there is none. `! npm test` and other commands that are .cmd files (`npx`, `pnpm`, `yarn`) run too, `! dir` says which line works, and a command that is stopped or times out takes the programs it started with it.

Upgrade: nothing to change. The first `bash` on PATH is still the one that runs, WSL's too; Git's is used when PATH has none. A local sandbox on Windows can now start a .cmd file by its bare name (`npm`); the command allowlist and denylist still see the name as you wrote it.
