---
"@omega/cli": patch
---

Fixed: in the full-screen chat, choosing the model that is already in use in `/model` saves it for the project, like any other choice. It said `model unchanged` and saved nothing, so a model you started with `--model` was not the one the next plain `omega chat` used. The line now reads `model unchanged — kept <model> (saved for this project)`. Esc still saves nothing.
