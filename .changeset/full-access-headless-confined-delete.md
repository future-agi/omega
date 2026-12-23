---
"@omega/cli": patch
---

Changed: a headless `omega chat` run with `--dangerously-allow-all-tools` now runs a shell command that deletes with `rm` or `find -delete`; 1.9.0 refused it (`no_interactive_channel`). With nobody to ask, full access approves it, so a build or test chain that ends by deleting a scratch file runs. This holds for `--json` too, in a script or with the prompt on the command line. Kernel confinement still keeps the delete inside the workspace and its temp directory. In an interactive session with its output on the terminal, such a command still asks every time. It is still refused where a person is at the terminal and chat cannot ask them: in a background lane of a line-mode session, or in a `--json` session you type into, with its output on the terminal. When the output goes to a file or a pipe, chat counts as headless and the command runs, also when you type the prompts.

Upgrade: to go on refusing such deletes in a script, put `{"no-delete": {"mode": "full-access", "tools": {"deny": ["*rm *", "*rm", "*-delete*"]}}}` in `~/.omega/permission-profiles.json` and add `--permission-profile no-delete` to the command. The rules compare the text of the command: they also refuse other text that matches, such as `docker run --rm` or `npm run farm`, and they miss `rm` written another way, such as `X=rm; $X file`, `r''m file`, or `rm` followed by a tab.
