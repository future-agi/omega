---
"@omega/cli": patch
---
Fixed: `--backend bedrock --model bedrock:<id>` and `bedrock/<id>` now ask Bedrock for `<id>`, in the chat and in `omega run`. Before, the name in front was sent as part of the model id. `--backend cohere --model cohere:<id>` and the other vendors Omega routes natively read it the same way. `omega chat --model bedrock:<id>` alone now says to pass `--backend bedrock --model <id>`.
