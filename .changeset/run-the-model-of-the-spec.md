---
"@omega/cli": patch
---

Changed: `omega workflow run` and `omega workflow eval` call the vendor that `--backend <vendor>` names, as their help said; before, the flag was ignored and echo answered. `omega eval`, `omega simulate` and `omega workflow run`, `eval`, `approve` and `resume` run an agent on the model its spec names, as `omega run` does. A project made with `omega init --model openai:<model>` ended there with "No provider is registered for model" even with its key set. With neither `--provider` nor `--backend`, a `vendor:model` agent now runs on that vendor when its key is set, so these commands can make model calls that cost money where they ended with an error before; an `echo` agent stays on echo. `--provider openai --model <model>` also works with the `echo` project that `omega init` writes.

Without a file, the value of `--backend` was read as the workflow file. Without a key for the vendor the command now ends with exit code 1 and names the key to set. `omega eval` takes `--backend` too, and runs `omega.eval.json` when no suite is named.

An agent that can not run says what to do: which key to set, where tools are declared, or which image a Docker sandbox needs. A missing workflow or suite file is named with the command to type, and a `--input-json` value that is no JSON says how to write it in PowerShell and cmd.

Upgrade: check scripts that pass `--backend <vendor>` to `omega workflow run` or `omega workflow eval`. They ended with exit code 0 on answers from echo. Now the vendor is called, which costs money; without its key the command ends with exit code 1, and with an unknown vendor name with 2. Set the key, or leave the flag out where echo should answer. A `vendor:model` agent now runs on that vendor, also without the flag, when its key is set.
