---
"@omega/cli": patch
---

Fixed: `omega init` in a folder that already holds its files now says what to do. After a first `omega init`, a second one names a few of the files instead of all 25 and prints the commands that open the project that is there. In a folder with your own `package.json` or `README.md`, it offers a folder of its own for the agent (`omega init my-agent`, with your options) before `--force`, which would replace your files. It still writes nothing, exits 1 and begins with `omega init would overwrite existing files:`.
