---
"@omega/cli": patch
---

Changed: `omega providers discover` and `add --discover` start chat on the first model listed that is not plainly an embedding, speech, image or video model, and name it. `omega providers discover <id> --default-model <id>` changes it, and `--project` or `--global` picks the file.

Changed: the commands for a provider you added say more. A failed `add --discover` says that the provider is saved. `remove` names the other `models.json` that also lists the id. A provider named like a built-in backend, such as `claude` or `local`, gets a line that chat uses the built-in one. `--key-stdin` refuses a text with a line break in it, since no request can carry it.
