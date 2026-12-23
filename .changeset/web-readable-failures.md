---
"@omega/cli": patch
---

Fixed: a turn that fails in `omega web` says what went wrong and which setting to change, such as `OMEGA_MODEL_API_KEY` for a refused key or `OMEGA_MODEL_BASE_URL` for an endpoint that cannot be reached. The page used to show the provider's raw reply or only `fetch failed`. Failed turns are now in the Traces tab and `GET /api/traces`, with an `error` and a `runId`. A message sent after the server has stopped is given back in the text box, with what to do, instead of `Failed to fetch`. A picture or a text that is too large to send names the limit, 200,000 characters for the whole message, and the text stays in the box. Programs that call the server need no change: `POST /api/chat` still answers a failed turn with 500 and `{ error }`, and `POST /api/chat/stream` still ends with a `data: {"error": ...}` frame.
