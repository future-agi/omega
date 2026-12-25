---
"@omega/cli": patch
---

Changed: in the full-screen chat started with `omega chat --model auto`, the provider that the chat starts on now comes first when another one is about as good for the question. A saved provider comes before a key in the environment. Before, the other provider could take ordinary and hard questions and those with a picture. A provider that is clearly better for the question still gets it. So with a saved ChatGPT sign-in and a key in `ANTHROPIC_API_KEY`, a hard question goes to `gpt-6.2-sol` on your plan and no longer to `claude-opus-5-6` on the key; an ordinary question goes to the key as before.

A question can cost more or less than in 1.10.1. With a saved Moonshot key and a key in `DEEPSEEK_API_KEY`, an ordinary question goes to `kimi-k3.1-pro` (2/10 USD per million tokens, input/output) and no longer to `deepseek-flash` (0.15/0.60). In one case a key takes the place of a sign-in: with a saved Google key and a saved GitHub Copilot sign-in, a question that mentions a picture file, such as `shot.png`, goes to `gemini-3.8-flash` on the Google key, and Google bills it; before, it went to Copilot. With the picture attached, the key answers as well; before, the chat chose Copilot and did not send the picture. The line `auto model:` names the model and the provider each time.

When your saved sign-in is no longer accepted, a question that goes to it ends with the hint to sign in again with `/login`. Before, the key answered it.

Upgrade: to choose the provider yourself, start with `omega chat --backend <provider> --model auto`, for example `omega chat --backend deepseek --model auto`. All questions then stay with that provider.
