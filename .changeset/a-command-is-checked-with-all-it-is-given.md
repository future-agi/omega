---
"@omega/core": minor
---

Changed: with `antiLeak`, the check of a command follows the links of its line, and takes the input of the command (`stdin`) into account where a program reads names of files from it, such as `xargs`. `DockerSandbox` now also reads the values of the command's own `env`, as `LocalSandbox` always did.

Upgrade: if a command of a `DockerSandbox` is now refused because a value in its `env` names a protected file, such as `{ DOTENV_PATH: ".env" }`, leave that variable out, or take the file out of `antiLeak`. Variables of the policy (`env`, `secretEnv`) are not affected.
