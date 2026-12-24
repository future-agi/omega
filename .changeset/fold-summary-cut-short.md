---
"@omega/cli": patch
---

Fixed: when an automatic chat fold asks for its summary in a fork of the session's last request, a summary that the model's output limit cut short is no longer used. Chat then sends the separate summary request, as it does for any other fork without a usable summary. Both requests count toward `/cost` and the session budgets.
