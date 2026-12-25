---
"@omega/cli": patch
---

Fixed: `omega doctor` warns when `omega chat` does not start on the saved backend because no backend has that name, or because it is a provider from `models.json` that is not in use or whose key is not set, and names the next command. A provider you added gets a tick when the chat starts on it. When its id is also a name of one of Omega's own backends, such as `local` or `claude`, the doctor warns that the chat starts on that one.
