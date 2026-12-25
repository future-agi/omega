---
"@omega/cli": patch
---

Changed: `/model auto` and `--model auto` now take the newest model of the same line and size, and none that its provider has ended. The provider stays the same. These choices are new, with prices in USD per million tokens (input/output):

| Provider | Question | 1.10.0 | Now |
| --- | --- | --- | --- |
| Anthropic | ordinary | `claude-sonnet-5-5` (2/10) | `claude-sonnet-5-6` (2/10) |
| Anthropic | hard | `claude-opus-4-8` (5/25) | `claude-opus-5-6` (4/20) |
| OpenAI, API key | short | `gpt-4.1-mini` (0.40/1.60) | `gpt-6-luna` (0.10/0.50) |
| OpenAI, API key | ordinary | `gpt-4o` (2.50/10) | `gpt-6.2-sol` (2/10) |
| OpenAI, API key | hard, or with a picture | `gpt-5.5` (5/30) | `gpt-6.2-sol` (2/10) |
| OpenAI, ChatGPT sign-in | hard | `gpt-5.5` | `gpt-6.2-sol` |
| OpenAI, ChatGPT sign-in | with a picture | `gpt-5.6-terra` | `gpt-6-luna` |
| OpenRouter | short, ordinary, or with a picture | `openai/gpt-4o-mini` (0.15/0.60) | `openai/gpt-6-luna` (0.10/0.50) |
| OpenRouter | hard | `anthropic/claude-opus-4.8` (5/25) | `anthropic/claude-opus-5.6` (4/20) |
| Google | hard, or with a picture | `gemini-2.5-pro` (1.50/7.50) | `gemini-3.8-flash` (1.50/7.50) |
| DeepSeek | with a picture | `deepseek-v4-flash-vision-exp` (0.15/0.60) | `deepseek-flash` (0.15/0.60) |
| Doubleword | every | `openai/gpt-oss-20b`, ended on 30 October 2026 | `deepseek-ai/DeepSeek-V4-Flash-0731` (0.09/0.18) |

The rows with a picture are for a picture that you attach in the full screen, and for a question that names a picture file, such as `shot.png`. A line chat, also with `--image`, goes only by the words of the question, as in 1.10.0. In 1.9.2 a picture went to `gpt-4o` (2.50/10) with an OpenAI key. Google and DeepSeek already answered with the new models when a chat asked for the old ones, so there only the name changes. Google bills half of its price in the table through 31 December 2026. DeepSeek's price is the one outside its peak hours; in them it bills twice as much for both. For a server at an address of your own, this changes nothing.

- The new OpenAI models think before they answer, and OpenAI bills that as output. So an answer can cost more although a token does not.
- `gpt-6.2-sol` and `gpt-6-luna` get at most 272,000 input tokens here, because longer requests cost more per token. So Omega summarizes a long chat earlier than it did with `gpt-5.5` and `gpt-4.1-mini`. `/model gpt-6-luna` and `/model gpt-5.5` take up to 922,000.

If your account can not use a new model, the same question goes to the model before it, or to the provider's default model when that one has ended. A line says so, and the new model is not chosen again. With two providers the model before it costs more than the question did in 1.10.0, as it already did at every start: a Qwen account without `qwen4-max` (1.413/4.24) gets `qwen-max` (1.60/6.40), and a Z.ai account without `glm-5.3-flashx` (0.37/1.25) gets `glm-4.6` (0.60/2.20). When that one is refused as well, only a model that costs no more than this question did before takes its place, and when none is left the chat says so and names `/model`. The rules of your company on models hold as before.

Your plan pays for a ChatGPT sign-in, so its rows have no price. In a line chat (`--no-tui`) with a ChatGPT sign-in, short and ordinary questions now go to `gpt-6-luna`, the default of a sign-in, as they do in the full screen. Before they went to `gpt-6.2-sol` there. The same holds for two more sign-ins in a line chat: with a Kimi sign-in every question goes to `kimi-for-coding` (before: `kimi-k3.1-pro`), and with a Qwen sign-in ordinary and hard ones go to `qwen3.8-max` (before: `qwen4-max`). These are the models of the sign-ins, as in the full screen; the older ones are for keys. A sign-in has no price per token. OpenAI ended `gpt-5.5` for sign-ins on 14 October 2026 and `gpt-5.6-terra` on 23 December. When the account does not have `gpt-6.2-sol`, a hard question goes on to `gpt-6-luna`; when it does not have `gpt-6-luna`, every question goes on to `gpt-6.2-sol`, then `gpt-6.1-terra`. When Codex CLI has saved the list of your account's models and `gpt-6.2-sol` is not on it, the biggest model on the list is chosen.

Upgrade: to stay on one of the older models, choose it yourself, for example with `/model gpt-5.5` or `--model claude-opus-4-8`. `/model auto off` ends the automatic choice.
