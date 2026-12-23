---
"@omega/cli": patch
---

Fixed: OpenRouter also answers 404 for a model that exists but is blocked by the privacy settings of the account, or that cannot take the tools or settings in the request. Chat then said that there is no such model, or only to choose another one. It now names the cause: for the first, the page where the settings are changed (https://openrouter.ai/settings/privacy); for the second, that this model cannot take the request.
