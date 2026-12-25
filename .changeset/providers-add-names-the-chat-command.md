---
"@omega/cli": patch
---

Changed: `omega providers add --discover` and `omega providers discover` end with the command that uses the provider, such as `Use it: omega chat --backend local-18080 --model stub-large`. When the provider's id is also a name of one of Omega's own backends, such as `local` or `claude`, they and `omega models add` name `/model` where it reaches the provider, and say that a chat starts on the provider only when it is added with another `--id`. With `--json` the output stays the same.
