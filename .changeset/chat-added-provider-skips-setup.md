---
"@omega/cli": patch
---

Fixed: `omega chat` no longer opens setup on a project whose model already works. A provider added with `omega providers add` counts as a ready provider, a model saved with `/model` whose provider has its key goes straight to the composer, and so does a launch that resumes a session with `--continue` or `--session`. Before, setup reopened on every launch with an added provider, Enter answered setup instead of sending the message, and its quick setup could replace the saved model. A new project still opens setup.
