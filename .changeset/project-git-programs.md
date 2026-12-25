---
"@omega/cli": patch
---

Changed: the git calls Omega makes itself, such as those behind `/diff`, `/review`, `/undo`, `/rewind`, background lanes and `--worktree`, now start only the programs of your own git settings (global or system), not those that only a project's `.git/config` or hooks folder names. Git LFS and git-crypt set up in the project with their standard commands keep working, `--worktree` still runs the project's hooks, and `/rewind` keeps and restores every file byte for byte. Git that you or the model run in the shell is not changed.

Upgrade: five things can look different in a project with such settings.

- **Project filters**: a filter set only in the project, such as one of `nbstripout --install`, is not started. Diffs then show the file as it is on disk, and a call that would store or write the wrong content, such as combining the changes of two lanes, stops first and names the `git config --global …` command that makes the filter yours.
- **Project hooks in lanes**: making a background lane no longer runs the project's `post-checkout` hook, and no call but `--worktree` runs a hook that only the project's settings name (git 2.54 and later). Put what a lane needs in your worktree setup, or set `core.hooksPath` in your global git settings.
- **File monitor**: `core.fsmonitor` is off in these calls. The results are the same; in a very large repository they can take longer. Git's automatic clean-up does not follow these calls either; it still follows your own.
- **Partial clones**: in these calls git fetches a missing object only from an `http`, `https`, `ssh` or `git` address, and not at all when the project's settings name a program for reaching it. `--worktree` from a ref that has to be fetched then stops and names the setting.
- **Submodules**: Omega's diffs name the old and the new commit of a changed submodule, also when `diff.submodule` is `log` or `diff` in your git settings.
