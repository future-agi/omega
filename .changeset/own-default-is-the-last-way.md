---
"@omega/cli": patch
---

Changed: when the provider you named with `--model <provider>/<model>` is down, the full-screen chat asks your other providers first, and only then the default model of the same provider with the same key. The line about the switch names that model, and says so when it costs more than the one you named. Before, the default model could come first, and the line named only the provider.
