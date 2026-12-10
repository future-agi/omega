# fixtures

`live-run.json` goes here. A `--live` run of `../demo.ts` writes it, for example through
`../record.sh`. It holds:

- the route and model the run used,
- every model reply in the vendor's wire format (OpenAI Chat Completions or Anthropic Messages),
  cut down to what a replay needs: message content, tool calls, finish reason and token counts (no
  reasoning text, provider metadata, response ids or costs; a Chat Completions reply that reasoned
  keeps one fixed marker, `"reasoning": "[reasoning not recorded]"`, because the runtime treats a
  turn that only reasoned differently from an empty one),
- the lines the live run printed.

Each entry of `exchanges` names its request by `requestDigest`: `sha256:` followed by the 64-digit
hex SHA-256 of the request's model, system and messages. It is a digest of the request, not a
credential. Copies of one request share a digest and are kept in the order the live run sent them,
also when copies were in flight at once. A call whose connection failed, before or during the reply,
is recorded with status 0 and an empty body. Fixtures written before this format name the digest
`key` and hold the bare hex; `--replay` still reads them.

No request headers and no key are recorded.

`--replay` reads this file. Each copy of a request gets the reply its live copy got, in order;
different requests may come in any order. A request whose recorded replies are used up, or that the
recording does not hold, stops the replay with a `ReplayDivergedError` that names the call and the
digest; so does a run that ends with a recorded reply unused. `demo.test.ts` checks that a replay
prints the recorded lines in order. Until a live run has been recorded, that test is skipped and says
why.

Nothing in this directory is written by hand.
