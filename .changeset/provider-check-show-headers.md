---
"@omega/cli": minor
---

Added: `omega provider check <model> --show-headers` lists the headers of a request that `omega chat` sends to the provider itself (not through the Future AGI gateway), built-in or your own, and sends nothing. With `OPENAI_BASE_URL` set it also names `session_id` for a model that is asked over `/responses`, which only a chat with openai as its backend sends there (`--backend openai`, or saved). Values are hidden, and a header whose variable is not set is named as not sent.
