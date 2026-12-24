---
"@omega/studio": minor
---

Added: `confinedSourceNodeCommand(args)`, which returns the command that runs source held in a string (`-e`) with the Node that is running, for a sandbox to run. Before `-e` it takes only the options that set the program's limits and `--import` with a `data:` URL; a script or any other option there is refused. It does not check what follows the source. `confinedScriptNodeCommand(args)` does the same for one script inside the sandbox's folder: it needs `--permission`, and takes only options that set the program's limits.
