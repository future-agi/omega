# Protocol model selection

The A2A and MCP mounts accept an optional model selector for a new stateless run.
The selector is forwarded unchanged as Studio's top-level `model`; Studio decides
whether it is configured and available. Omitting it preserves existing defaults.
There is no silent fallback. Both mounts reject non-string and blank values
(including `null`) with JSON-RPC `-32602` before upstream work (A2A: HTTP 200;
MCP: HTTP 400).

## A2A

For `message/send` and `message/stream`, set the literal dotted configuration key:
`params.configuration = {"omega.model": "provider:model-id"}`. It is not a nested
`omega` object and is not message metadata. The same extension works with
`SendMessage` and `SendStreamingMessage`. Existing message, streaming, version,
authorization and configuration rules otherwise remain unchanged.

## MCP

`tools/list` advertises optional `model: {type: "string", pattern: "\\S", description}`
beside `input` for an entry with exactly one agent whose model can be chosen, and for
one whose options the caller may not read. Any other entry takes no model: a call that
names one gets a tool result with `isError: true` and `code: "invalid_run"`.
Call with `params = {name: "entry-id", arguments: {input: "hello",
model: "provider:model-id"}}`. Sibling `params.context` remains application data,
not model configuration. Approval continuations must repeat the same arguments,
including the model; they cannot change an already-started run's selector.

## Typed failures

Studio HTTP 400 `model_unknown` and HTTP 422 `model_unavailable` become A2A
HTTP 200 JSON-RPC errors with numeric code `-32000` and message `Model selection
failed`. On `message/send` and `message/stream`, `error.data = {code, model,
reason?}`. On `SendMessage` and `SendStreamingMessage`, `error.data` is an array
of one `google.rpc.ErrorInfo` (A2A 1.0 §9.5) with reason `MODEL_UNKNOWN` or
`MODEL_UNAVAILABLE`, domain `omega.futureagi.com` and string `metadata`
`{model, reason?}`. REST `message:send` and `message:stream` answer HTTP 400
(`INVALID_ARGUMENT` for an unknown model, `FAILED_PRECONDITION` for an
unavailable one) with that ErrorInfo in `details`. A rejected streaming send
returns this JSON error before opening SSE. MCP returns HTTP 200 with
`result.isError = true` and one text content item containing the
`{code, model, reason?}` object as JSON.
`reason` is included when Studio supplies a string. Upstream messages and
other details are not exposed. Other failures retain their previous mapping.

# Assistants on /mcp and /a2a

`/mcp/{assistantId}` and `/a2a/{assistantId}` accept a run preset id (an assistant) in place of an entry id. An entry
id wins when both exist. A preset id is read through the caller's own authorization (`getPreset`), so an assistant the
caller cannot read answers exactly like an id that does not exist.

- **MCP:** `/mcp` `tools/list` adds one tool per preset after the entry tools. The tool name is the preset id, and its
  input schema is the preset's entry schema. A name that is also an entry id lists the entry only. The list reads at most
  1000 presets and omits the rest with one stderr line. A caller whose policy may not list presets (a filtered or refused
  caller) gets the entry tools only. `/mcp/{presetId}` lists exactly that tool. Calling a preset tool runs its entry
  with `preset: {id}`.
- **A2A:** `/a2a/{presetId}` serves a card named for the preset, with its own endpoint and skill id. `SendMessage` runs the
  preset's entry with that preset. On a preset route a task answers only when the preset started it: `GetTask`,
  `CancelTask` and a continuing `SendMessage` for a task of the entry route or of another assistant answer not found.
  The entry route keeps reading every task of its entry, because runs of an entry can carry its default preset.
  A thread belongs to the entry, not to one assistant: a `contextId` of a thread made through another assistant of the same
  entry is accepted, and the new task is still bound to the preset that started it.
  `SendMessage` with a push callback is refused on a preset route; push notification configs answer not found and
  `ListTasks` returns no tasks there.
- A preset whose entry is not ready answers like an unavailable entry.
