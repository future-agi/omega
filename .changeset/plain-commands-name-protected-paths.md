---
"@omega/core": patch
---

Fixed: a `DockerSandbox` and a remote sandbox refuse a command without a shell, too, when one of its words is a path that `antiLeak` protects, as they do for a shell line and as `LocalSandbox` does for both.

Upgrade: if a command has to use such a path, take the path out of `forbiddenPaths`, `forbiddenNames` or `readOnlyNames`. Commands on other files run as before. Inside a longer text, a path counts only beside a quote, and not in the task of a coding agent such as `claude` or `codex`. A word that only leaves a path out, such as `--exclude=.env` for `tar` or `rsync`, is not refused.
