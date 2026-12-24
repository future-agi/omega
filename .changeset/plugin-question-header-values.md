---
"@omega/cli": patch
---

Changed: before you approve a plugin, and in `omega plugins enable`, the value of a header is shown as `[redacted]`, unless it is a reference to a setting such as `${config:NAME}`. The same goes for a variable whose value looks like a key, or is one word under a name such as `ACME_TOKEN`. The text names every header and variable whose value is not shown. Commands, paths and options stay readable, and so does a variable that the command or the value of another variable uses itself, such as `sh -c "$NAME"`. A key inside such a value is masked. Below the values the text warns that a value which is not shown can be part of what the command runs. Only a plain `docker run -e NAME image`, also with `podman` or `nerdctl`, says instead that the value is used.
