---
"@omega/cli": patch
"@omega/core": minor
---

Fixed: `omega chat --model openai/<name>` now answers when `OPENAI_BASE_URL` points to your own server and that server has only the Chat Completions API. Omega asks the Responses API first, as before, and uses Chat Completions once the server says that it does not have it (404 or 405). Before, the turn failed with that 404, although `--backend openai --model <name>` worked with the same server. Any other error of the server is shown as before, and OpenAI's own address still gets one request. With `OMEGA_OPENAI_API_MODE=chat` your own server is asked over Chat Completions from the start; before, this setting did not count for `--model openai/<name>`.

In `@omega/core`, `createOpenAIAdaptiveProvider` has a new option for this, `responsesFirst`: the settings of a Responses provider that is asked first for every model name.

<!-- api-compatible: @omega/core#OpenAIResponsesAdaptiveProvider.honorsMaxOutputTokens - the type widened from true to boolean, which is what the ModelProvider interface declares; it is false only when the new responsesFirst option says so -->
