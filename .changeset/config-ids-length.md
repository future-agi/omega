---
"@omega/cli": patch
---

Fixed: a `backend` or `fetchProvider` in a chat config file that has more than 200 characters is ignored, with a warning that names the key. Before, `omega doctor` printed all of it. When `backend` is ignored, the `model` of the same file is not used either. Ids added with `omega providers add` have at most 64 characters, so ordinary names stay as they are.
