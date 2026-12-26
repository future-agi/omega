---
"@omega/cli": patch
---

Changed: more commands that only show something run without a question while you are at the chat. New are `git show`, `git diff` and `git log` with the options that models like to write out (`--decorate`, `--no-ext-diff`, `--unified=3`, `--patch`), `git clean -n`, `git diff-tree` and `git show-ref`, tests such as `[ -f a.txt ]`, a `sleep` of up to 30 seconds in the whole line, `set -e`, `exit`, `command -v`, and `sed` with one replacement that it only prints.
