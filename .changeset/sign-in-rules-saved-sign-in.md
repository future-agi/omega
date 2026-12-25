---
"@omega/cli": patch
---

Fixed: when the managed settings allow only a sign-in in the browser, `omega chat --model openai/<model>` starts with the saved ChatGPT sign-in. Before, Omega refused it for the login method `api-key`, although no key was used.
