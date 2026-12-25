---
"@omega/cli": patch
---

Fixed: names from a project's settings are shown as plain text. A `model`, `backend` or `fetchProvider` in a chat config file that holds a control character is ignored, with a warning that names the key and not its value. When `backend` is ignored, the `model` of the same file is not used either. Control characters in `--model` and `--backend` of `omega chat`, or in a variable that names the chat's model, are removed, and one line on stderr says so. In a `models.json` or `models.yaml` they are removed from labels and names, and a model id that holds one is refused, as other invalid ids are. Ordinary names stay as they are.
