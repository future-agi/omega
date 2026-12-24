---
"@omega/cli": patch
---
Fixed: in a line-mode chat on your own endpoint, `/model` stays on that endpoint when its model id starts with `bedrock:`. The chat moves to another Bedrock model only when it was started on `--backend bedrock`.
