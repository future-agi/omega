---
"@omega/cli": patch
---

Changed: before you approve a plugin, and in `omega plugins enable`, the value of a header is shown as `[redacted]`, unless it is a reference to a setting such as `${config:NAME}`. The same goes for a variable whose value looks like a key, or is one word under a name such as `ACME_TOKEN`. The text names every header and variable whose value is not shown. Commands, paths, options and variables that make a program run something, such as `NODE_OPTIONS`, stay readable. So does a variable that the command or the value of another variable uses, such as `sh -c "$NAME"`. A key inside such a value is masked too. When the command uses a value that is not shown, the text says so: that the value is only used, as with `--token $NAME`, in a header or in an address, or, when that is not certain, that it can be part of what the command runs.
