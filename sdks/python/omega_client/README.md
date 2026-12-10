# Omega Python client (`omega-client`)

A zero-dependency Python 3.10+ client for an Omega deployment (`omega serve` / `omega dev`), synchronous by default with an asyncio API in `omega_client.aio`. Uses only the Python standard library at runtime.

## 5-Line Quickstart

Install `omega-client` from PyPI (or from source in `sdks/python/omega_client`; on Debian/Ubuntu, create a virtualenv first if `pip` is not installed globally, e.g. `python3 -m venv .venv && . .venv/bin/activate`):

```bash
pip install omega-client
# Or install directly from a source checkout:
# python3 -m pip install ./sdks/python/omega_client
```

```python
from omega_client import connect

client = connect("http://127.0.0.1:4100", "YOUR_BEARER_TOKEN", timeout=45)
thread = client.threads.create({"entryId": client.entries()["entries"][0]["id"]})
# The bundled Docker `support-desk` sample (`support` entry) expects `{"message": "..."}`;
# plain string-input entries (e.g. `omega init` greeter's `agent` entry) accept `{"input": "Hello"}`.
run = client.runs.wait({"input": {"message": "Where is my order A-1001?"}}, thread_id=thread["id"])
print(run["output"])
```

> `omega-client` is published on PyPI (`pip install omega-client`) and also installs cleanly from a source checkout via `python3 -m pip install ./sdks/python/omega_client` (or `python3 -m pip install .` inside this directory).

## Client behavior & security invariants

`connect` performs no request. The token is sent only as an Authorization bearer header. URLs containing credentials, a query or a fragment are refused; redirects are not followed and cookies are not retained. Exceptions mask the token's raw, JSON-escaped and percent-encoded spellings.

`connect(url, token, *, timeout=45, headers=None, connect_timeout=None)`: `headers` (keyword-only) is a mapping of extra request headers sent on every request, streams and their reconnects included, beside the bearer token, for example `{"x-tenant": "acme"}` for a server whose `authenticate` hook reads it. Names are header tokens, each once in any case; values are strings of printable ASCII or tabs, trimmed of leading and trailing spaces and tabs, and `None` leaves a header out. The mapping is copied when the client is made. The JavaScript client follows the same rule. `RemoteAgentError` `invalid_request` refuses, when the client is made and without repeating any value:

- `authorization`: pass the token as `api_key` (`get_client`, `get_sync_client`) or `token` (`connect`);
- `idempotency-key`: pass `idempotency_key` to the methods that take one;
- `last-event-id`: the stream's resume cursor, set with `last_event_id`;
- `accept`, `content-type`, `accept-encoding`, `origin`, `cookie` and `prefer`: the client sets them per request;
- the HTTP connection's own `host`, `content-length`, `transfer-encoding`, `connection`, `keep-alive`, `te`, `upgrade`, `expect` and `proxy-*`;
- an empty value, other types and control characters.

A refused header names its lower-cased name (cut to 64 characters when it is longer) and does not repeat its value. A store call's `headers=` follows the same rule. `request(method, path, body=..., headers=...)` can also send `accept`, `content-type`, `accept-encoding`, `origin`, `cookie`, `prefer` and `idempotency-key`; it refuses `last-event-id` and the connection's headers, and an `authorization` header other than this client's bearer token. No `content-type` is sent on a request without a body; `request()` refuses one given without a body. Per-call headers take the place of a client header with the same name.

`timeout` applies to each request except `runs.wait` and `runs.join`, which wait for the run to settle, as in LangGraph's synchronous client. With the asyncio client, a cancelled `runs.wait` or `runs.join` keeps its worker thread until the run settles; cancel the run with `runs.cancel`, or bound the wait with `asyncio.wait_for` knowing the thread stays busy.

`connect_timeout` (seconds) is off unless you set it. It bounds connecting and the wait for response headers on `runs.join` and on a waiting start such as `runs.wait`, which send `Prefer: respond-early`: a server that answers the token sends the head at once and the body when the run settles, so the bound ends at the headers and the body read has no limit. A server that ignores the token sends no head until the run ends, and a bound would fail every wait longer than it: set it only for a server that answers early. Without `connect_timeout`, Python's `urllib` adds no limit of its own to it: the 300-second `headersTimeout` of Node's `fetch` does not apply here, though a proxy in the path can have an idle limit of its own. If this Python's HTTP client does not expose the response socket, `runs.join` fails with code `unsupported_runtime` rather than stop the body read at `connect_timeout`; use `runs.wait`, or raise `connect_timeout`. `connect`, `async_connect`, `get_sync_client` and `get_client` take it, and it must be a finite positive number.

`client.close()` releases nothing, because each request opens and closes its own connection: it can be called more than once, and requests after it still work. `with connect(url, token) as client:` closes the client on exit.

Differences from LangGraph's Python client: there is no `params=`; per-call `headers=` is on the five store methods only; `headers=` is keyword-only everywhere; refused headers raise `RemoteAgentError` rather than `ValueError`.

## LangGraph-style client constructors

```python
from omega_client import get_client, get_sync_client

client = get_sync_client(url="https://agent.example.com", api_key="YOUR_BEARER_TOKEN")
async_client = get_client(url="https://agent.example.com", api_key="YOUR_BEARER_TOKEN", headers={"x-tenant": "acme"}, timeout=45)
# In an async function: entries = await async_client.entries()
```

Both factories require keyword-only `url` and `api_key` strings; other types raise
`ValueError` immediately, before any request. `get_sync_client` returns the same client
as `connect(url, api_key, timeout=timeout, headers=headers, connect_timeout=connect_timeout)`, and `get_client` returns the same asyncio
facade as `async_connect`. `headers` defaults to `None` and is checked as for `connect`. The latter factory is also available from `omega_client.aio`;
construct it without `await`, then await its methods. `timeout` defaults to 45 seconds.
Construction sends no request. All resources, bearer headers, validation and server
refusal status, code and details remain unchanged; the factories add no retries.

## Operations

- `info()`, `entries()` and `request(method, path, body=..., headers=...)`.
- `assistants.list`, `get`, `create`, `create_version`, `update`, `activate`, `diff`, `set_default`, `delete`.
- `evaluators.list`, `get`, `get_version`, `create`, `delete` for named, versioned experiment evaluators.
- `experiments.start`, `list`, `get`, `compare` to run a dataset through an entry and read the scored result.
- `datasets.list`, `get`, `delete`, `add_row`, `update_row`, `delete_row` for the local datasets `omega serve` keeps, and `runs.test_row(run_id, node_id=..., superstep=None)` for the row that keeping a step as a test would write (nothing is stored); one request each, no idempotency key, no retries.
- [`datasets.add_rows(name, rows, batch_size=2, idempotency_key=upload_id)`](../../../docs/public-docs/how-to/deploy/add-dataset-rows-in-bulk.md) sends validated rows in batches with a key per batch and no automatic retries. Save a unique upload ID (1 to 200 visible ASCII characters); the default is random per call. `replayed` counts acknowledged batches from an earlier submission. First-batch SDK errors expose `batch`, `first_row`, `row_count`, `refused`, `outcome` and `idempotency_key`. Later failures return a plain `{name, message, status, code, outcome}` in `result["errors"][0]["error"]`. A 4xx refuses the current attempt, except a 409 without `invalid_dataset` has outcome `unknown`. For an unknown write, [replay the complete original upload with the saved ID](../../../docs/public-docs/how-to/deploy/add-dataset-rows-in-bulk.md#reconcile-an-uncertain-write). If the server reports an invalid token file at startup, [use a fresh path and keep the store](../../../docs/public-docs/how-to/deploy/add-dataset-rows-in-bulk.md#use-a-fresh-token-file).
- `interrupts.list`, `get`, `resolve`; list filters use `run_id` and `thread_id`.
- `interrupts.list`, `get`, `resolve`, `resolve_many`; list filters use `run_id` and `thread_id`.
- `threads.create`, `list`, `search`, `count`, `get`, `update`, `delete`, `state`, `history`, `get_state`, `get_history`, `update_state`, `copy`, `stream`.
- `threads.chat.get`, `send`, `edit`, `retry` read a thread's chat and write turns; each write answers a run (`background`, `idempotency_key`), whose reply streams on `runs.join_stream`.
- `threads.create(body=None, *, thread_id=None, if_exists=None, metadata=None, graph_id=None, ttl=None, supersteps=None, idempotency_key=None)` and `threads.update(thread_id, body=None, *, metadata=None, ttl=None)` (also async) take LangGraph's keywords: `graph_id` is sent as `entryId`, and `ttl` (an int number of minutes or `{"strategy": "delete", "ttl": minutes}`, as a keyword or in the body) as `{"strategy": "delete", "ttlMinutes": minutes}`, 1 to 525600. Under `omega serve` a sweep deletes the thread once that many minutes pass without activity and every run on it has finished (succeeded, failed or cancelled); an interrupted or waiting run keeps it. On `threads.update`, a body `{"ttl": None}` clears it. Other strategies, non-int or out-of-range minutes, a field set in both the body and a keyword, `supersteps`, and an update with nothing to change raise `ValueError` before any request.
- `crons.create`, `create_for_thread`, `list`, `count`, `get`, `update`, `run`, `pause`, `resume`, `delete`.

- `crons.create`, `create_for_thread`, `list`, `count`, `search`, `get`, `pause`, `resume`, `delete`.
- `receipts.list(*, run_id=None, thread_id=None, interrupt_id=None, limit=None)` (also async) reads the audit trail of writes, newest first (`ReceiptList`), and `receipts.verify()` checks its hash chain (`ReceiptVerification`); filters and `limit` (1 to 1000) are checked before any request, and neither call retries.
- `runs.create`, `wait`, `stream`, `get`, `list`, `join`, `join_stream`, `cancel`, `state`, `get_breakpoints`, `set_breakpoints`, `evaluate`, `evaluations`, `delete`: `runs.delete(run_id, *, idempotency_key=None)` (also async) sends a bodyless DELETE with an encoded run id and optional `Idempotency-Key`, returns the 200 body (`RunDeleted` in `omega_client.types`), with `receiptId` added when the server names the write receipt the deletion left in `studio-receipt-id`, and is not retried; empty/non-string ids fail before dispatch. LangGraph's `runs.delete(thread_id, run_id)` also works: the run id alone selects the run (see "LangGraph-style run calls").
- `runs.create`, `wait` and `stream` take `after_seconds=` (also async): a whole number of seconds from 0, sent as `afterSeconds`, before the run starts; the run is `queued` until then and `0` starts it now. Bool, float and negative values, and a body that already has `afterSeconds`, raise `ValueError` before any request.
- `runs.create`, `wait` and `stream` take `if_not_exists=` (`"create"` or `"reject"`; thread runs only), `on_disconnect=` (`"cancel"` or `"continue"`) and `durability=` (`"sync"` or `"exit"`) (also async), each sent as its camelCase body field (`ifNotExists`, `onDisconnect`, `durability`) only when not `None`; `if_not_exists="create"` creates the thread with that id together with the run. Another value, a body that already has the field, `if_not_exists` without `thread_id`, and any of them with `command=` raise `RemoteAgentError` `invalid_request` before any request. `runs.create_batch` raises `ValueError` before the request for a body with `ifNotExists`, as for the other thread fields.
- `runs.cancel_many(*, thread_id=None, run_ids=None, status=None, action="interrupt")` (also async): cancel 1–100 runs by id (list or tuple), or a thread's `pending` (queued), `running` or `all` (queued and running) runs, in one `POST /studio/v1/runs/cancel`; return the server's `{"cancelled": [...], "skipped": [...]}` (`RunsCancelled` in `omega_client.types`). Neither or both selectors, `status` with `run_ids`, a missing `status` with `thread_id`, another status or action, and blank, duplicate or more than 100 ids raise `RemoteAgentError` `invalid_request` before dispatch; no retries.
- `runs.create_batch(runs, *, idempotency_key=None)` (also async): start 1–100 stateless run dictionaries in a list/tuple with one batch POST; return the ordered `runs` list. Invalid containers/items raise `TypeError`, invalid sizes or any `threadId`/`thread_id`/`thread` field (even null) raise `ValueError` before dispatch; other fields pass through as in `runs.create`. The key covers the whole batch; server errors retain status, code and details, with no retries.
- `store.put_item(namespace, key, value, *, index=None, ttl=None, ttl_seconds=None)`: `ttl` is minutes, as in LangGraph, sent as whole `ttlSeconds` (at most 525600 minutes; decimal minutes such as 2.05 are sent as 123 seconds); `None` sends no TTL, so the item does not expire; a value that is not positive, not whole seconds or above a year, or giving both `ttl` and `ttl_seconds`, raises `RemoteAgentError` `invalid_request` before any request.
- `store.put_item`, `get_item`, `delete_item`, `search_items` and `list_namespaces` take a keyword-only `headers=None`: extra request headers for that call, sent over the client's `headers` (the call's value wins for the same name in any case). They follow the rule of `connect`'s `headers`, so the call keeps its JSON headers, and `None` leaves a header out; refused ones raise `RemoteAgentError` `invalid_request` before any request.

Request bodies retain the protocol's JSON field names. Python options use `thread_id`, `idempotency_key`, `stream_mode`, `last_event_id`, `max_reconnects`, `reconnect_delay` and `idle_timeout`. Timeouts and delays are in seconds. `runs.create` starts a background run; `runs.wait` joins a response whose status is `queued` or `running`.

`runs.create`, `runs.wait` and `runs.stream` take LangGraph's `command={"resume": value, "update": {...}, "goto": ...}` (the `Command` type) with `thread_id` to resume the thread's run waiting at an interrupt, and return, wait for or stream the run that carries on. `resume` answers the interrupt (one: its answer, or a mapping whose one key is its id; several: a mapping keyed by interrupt id, answering some or all of them; a key is the id an `__interrupt__` item carries, or a bridged entry's LangGraph id, and it names one of this thread's waiting interrupts: an id of another thread's interrupt, an id already answered, or an id that names no interrupt is refused with nothing decided; with one interrupt waiting, a mapping is an id map only when every key is an interrupt id (an interrupt id is a 32-hex LangGraph id, or a listed id `<run>:wait:...` or `<run>:approval:...` whose run is this thread's run, a UUID, or a server run id `<prefix>_<uuid>`, such as the native `workflow_run_<uuid>`), and any other mapping is the answer). `update` writes state channels before the run carries on (a mapping, or a sequence of `(channel, value)` pairs, which LangGraph's `Command(update=...)` takes too, sent as a list of `[channel, value]` pairs), and `goto` names the node or nodes to run next: a node name, a Send `{"node": ..., "input": ...}` (or LangGraph's `Send`), or a list of them. A command with `update` or `goto` goes in the thread's run request, and the server resumes the waiting run with it: a LangGraph entry takes all three as one native `Command`; a native workflow takes `update` and `goto` beside `resume`, as one decision that answers the interrupt in a new run on the thread, which writes the update and adds the `goto` targets to the step that resumes the waiting node (the waiting node still resumes with its answer; a `goto` target does not use up the trigger it would run on, so a join runs again when its trigger comes, and the nodes a target's edges lead to run again even if they already ran, and so do the nodes those lead to, which can make the run wait again; a `goto` to a wait or approval that has its answer asks it again; edges that close a loop do not trigger a node again, and a `goto` into a loop keeps the earlier behaviour there). A `goto` without `resume` runs its targets and the new run waits at the same node again. A command with only `update` is refused with a 400 `invalid_run` naming `command.resume`, a target the workflow does not have with a 409 `invalid_run` naming `command.goto` and the node, and a waiting run outside the runs the front authorized (one that paused after the check) with a retryable 409 `invalid_run`: send the command again. The client sends a native `goto` as it sends any other: the server decides. A `None` `resume`, `update` or `goto` is refused (leave the field out; an id-keyed `None` answer in a `resume` mapping is sent). An empty `update` beside a `resume` or a `goto` is sent as given and changes nothing, as in LangGraph. `command=None` is no command, as in LangGraph: the call starts an ordinary run. `graph`, other keys, a command with none of the three, an empty `update` (a mapping or a sequence) with neither a `resume` nor a `goto`, a malformed `update` or `goto`, a non-null `input` and other run fields are refused before any request. The client refuses a malformed command with `invalid_request` before sending; a server that receives one answers `invalid_run` (400), except that a `goto` to a node a LangGraph bridge entry's graph does not have is a 409 `invalid_run` (the bridge's resume check, which every resume of that entry shares). A `resume`-only command is not deduplicated across retries: `idempotency_key` goes on the resolve request only, so a retry after the interrupt was answered raises `no_waiting_interrupt`; find the resumed run with `runs.list(thread_id=...)`. A command with `update` or `goto` sends `idempotency_key` on its run request, so a retry with the same key answers with the same run.

### Cancel and wait for a run

`runs.cancel(run_id, action="interrupt", *, wait=False)` supports LangGraph's wait option,
but takes the run id alone, not a leading thread id.

```python
stopped = client.runs.cancel(run_id, wait=True)
print(stopped["status"])
```

Without `wait`, or with `wait=False`, the call still makes only the existing
`POST /studio/v1/runs/{run_id}/cancel` with `{}` and returns its response unchanged.
The default `interrupt` action keeps the run's steps and checkpoints; `action="rollback"`
adds `?action=rollback` and deletes the run instead.

Rollback returns the cancel response without joining, even with `wait=True`.
With `wait=True`, a successful interrupt is followed by exactly one
`GET /studio/v1/runs/{run_id}/join`, with no body or query. The call returns the joined
run dictionary unchanged once it stops executing (including when paused or waiting),
not the cancel response. `wait` is keyword-only and never sent to the server. It must
be a boolean: `None`, integers and strings raise `RemoteAgentError` with code
`invalid_request` before any request.

A refused cancel never joins. Refusals from either request keep their status, code and
details; neither request retries, including on 503. A refused join is surfaced rather
than replaced by the cancel response. With `wait=True` the cancel request has no timeout,
as in the JavaScript client, and the join is bounded by `connect_timeout` until its response
headers arrive, when one is set. Without `wait`, the cancel uses the client's configured timeout.

The asyncio facade exposes the same option with
`await client.runs.cancel(run_id, wait=True)` and the same validation and results.
Cancelling the awaiting task does not stop the worker thread or undo an accepted cancel.

### Experiments

`client.experiments` returns the server's JSON dictionaries unchanged:

| Method | Request | Result |
| --- | --- | --- |
| `start(body, *, idempotency_key=None)` | `POST /studio/v1/experiments` | The experiment as it begins (HTTP 202) |
| `list(*, dataset=None, entry=None)` | `GET /studio/v1/experiments` | `{ "experiments": [...] }`, newest first |
| `get(experiment_id)` | `GET /studio/v1/experiments/{id}` | The experiment with every row's result |
| `compare(experiment_id, baseline_id)` | `GET /studio/v1/experiments/{id}/compare?baseline={baseline_id}` | Verdict, changes and paired rows |

An empty id, dataset or entry raises `RemoteAgentError` with code `invalid_request` before any request. `start` returns while rows still run: call `get` again until `status` is not `running`.

### Named evaluators

`client.evaluators` returns the server's JSON dictionaries unchanged:

| Method | Request | Result |
| --- | --- | --- |
| `list(**query)` | `GET /studio/v1/evaluators` | `{ "evaluators": [...], "total": ... }` |
| `get(name)` | `GET /studio/v1/evaluators/{name}` | Latest evaluator version |
| `get_version(name, version)` | `GET /studio/v1/evaluators/{name}/versions/{version}` | One immutable version |
| `create(body)` | `POST /studio/v1/evaluators` | Created or unchanged latest version |
| `delete(name)` | `DELETE /studio/v1/evaluators/{name}` | `{ "protocol": 1, "evaluator": ..., "versions": ... }` |

Path segments are encoded. Only `limit` and `offset` query keywords are sent; omitted or
`None` values leave the server defaults of 100 and zero in place. `limit=0` returns an empty
page. Results are ordered by name, and `total` counts names rather than versions.

Create takes `{ "name": ..., "judge": ..., "description": ... }`, with `description`
optional and `judge` a server-validated experiment evaluator specification. **Creating an
existing name creates a new version when its judge or description changes.** Identical
input returns the unchanged latest version (HTTP 200 rather than 201). A version contains
`name`, `judge`, optional `description`, `version` and `createdAt`. Deleting a name removes
all its versions.

For an evaluator already registered as `quality`:

```python
page = client.evaluators.list(limit=20, offset=0)
latest = client.evaluators.get("quality")
saved = client.evaluators.create({
    "name": latest["name"], "judge": latest["judge"], "description": "Checks response quality",
})
pinned = client.evaluators.get_version("quality", saved["version"])
```

Non-dictionary create bodies, missing/non-string/empty names, and versions that are not
integers from 1 through 9007199254740991 raise `RemoteAgentError` with `invalid_request`
before dispatch. Booleans are not versions. The server validates name syntax, judge
specifications, descriptions and pagination. Server refusals preserve status, code and
details, including `invalid_evaluator`, `evaluator_not_found`, `version_not_found` and
`payload_too_large`; nothing is retried, including on 503.

The `omega_client.types` module exports `EvaluatorCreate`, `EvaluatorVersion`,
`EvaluatorList`, `EvaluatorDeleted` and `EvaluatorQuery` TypedDicts. The asyncio facade
exposes the same resource and arguments: `await client.evaluators.get_version("quality", 2)`.
Validation runs when awaited, before any request.
### Resolve interrupts together

`interrupts.resolve_many(items, *, background=False, idempotency_key=None)`
sends one `POST /studio/v1/interrupts/resolve` with `{"resolutions": items}`.
Use distinct open waits or approvals at one run's current waiting checkpoint.
The server validates the whole batch before deciding anything and returns
`{"receipts": [...]}` in request order. The client returns that dictionary unchanged.

```python
result = client.interrupts.resolve_many([
    {"interruptId": "wait-id", "decision": "answer", "answer": "Proceed"},
    {"interruptId": "approval-id", "decision": "approve"},
], background=True, idempotency_key="decision-batch-1")
print(result["receipts"])
```

Item keys keep the wire spelling `interruptId`, not `interrupt_id`.
`background=True` sends `Prefer: respond-async` (202 once decisions are recorded);
`idempotency_key` sends `Idempotency-Key`, whose replay returns the same receipts
for 24 hours. Empty or non-list inputs, non-dictionary items, and missing,
non-string or blank interrupt ids raise `RemoteAgentError` with `invalid_request`
before any request. The server checks decision semantics, duplicates, ownership
and checkpoint validity. Refusals preserve status, code and details, including
named ownership refusals. Nothing is retried, even on 503, and there is no
fallback to individual resolves.

`omega_client.types` exports `InterruptResolution`, `InterruptsResolveRequest`
and `InterruptsResolved`. The asyncio facade exposes the same method as
`await client.interrupts.resolve_many(items, ...)`, with validation when awaited.

### Search assistants by graph and sort before paging

`assistants.search(*, entry=None, graph_id=None, name=None, metadata=None, limit=10,
offset=0, sort_by=None, sort_order=None)` asks the server (`POST /studio/v1/presets/search`)
and returns one page of matching assistant dictionaries. `graph_id` aliases `entry` and is
sent as `entryId`; different values for both raise `ValueError` before any request. `name`
is a case-insensitive part of the name, and `metadata` must equal the active version's
`config.metadata` values.

```python
assistants = client.assistants.search(
    graph_id="support", sort_by="updated_at", sort_order="desc", limit=10, offset=0,
)
```

`sort_by` accepts `name`, `created_at` or `updated_at` (`createdAt` and `updatedAt` also
work); `assistant_id` and `graph_id` raise `ValueError` before any request, because the
server cannot sort by them. `sort_order` is `asc` (the default with a sort key) or `desc`.
Without `sort_by` the server's order applies: newest first. `limit` is 1 to 1000 and a
`limit` above 100 is read 100 at a time. `assistants.count(*, entry=None, graph_id=None,
name=None, metadata=None)` is one `POST /studio/v1/presets/count` with the same filters:
`graph_id` (LangGraph's name for the entry) is sent as the same `entryId` as `entry`, must be a
non-empty string and must agree with `entry` when both are given, or `ValueError` is raised
before any request, as `search` does. An auth decision that returns a
`filter` for a preset search or count is refused with 403, because presets cannot be
scoped. Server refusals preserve status, code and details; nothing is retried and no
partial result is returned.

### Update an assistant's configuration

`assistants.update(assistant_id, body)` is LangGraph's name for
`assistants.create_version(assistant_id, body)`: create a new version and make
it active. Both send one `POST /studio/v1/presets/{assistant_id}/versions` with
the same body and headers and return the server's assistant dictionary.

```python
assistant = client.assistants.update("as_1", {
    "config": {"instructions": "Answer briefly.", "tools": []},
    "note": "Use a concise answer without tools",
})
print(assistant["activeVersion"])
```

The body carries the **whole configuration** in `config`, with an optional
`note`. It **replaces, never merges**, the previous configuration: include every
configuration field you want the new version to keep. The client neither reads
nor merges an existing version, and sends no separate activation request.
Use `activate` or `set_latest` to select an already-saved version instead.

`assistants.get_versions(assistant_id, metadata=None, limit=10, offset=0)` follows LangGraph's argument order, with `metadata` second: `get_versions("as_1", {"team": "a"}, 5)`. Keyword calls (`limit=5`) work as before; a call that passed `limit` and `offset` by position now passes `metadata` first. With `metadata`, it keeps the versions whose own `config.metadata` holds every key given, equal as JSON. The server has no versions route that filters, so the client filters the one read of the assistant before `offset` and `limit`.

Both names require a dictionary body; a non-object body (including `None` or a
list) raises `RemoteAgentError` with code `invalid_request` before any request.
The server validates the configuration's fields. Neither name retries,
including on 503; server refusals preserve their status, code and details.
The asyncio facade exposes the same method as
`await client.assistants.update(assistant_id, body)`, with validation performed
when awaited, before dispatch.

#### LangGraph's keyword form

`assistants.create(entry_id, *, config=None, context=None, metadata=None, assistant_id=None, if_exists=None, name=None, description=None)`
and `assistants.update(assistant_id, *, graph_id=None, config=None, context=None, metadata=None, name=None, description=None)` also take
LangGraph's keywords (`entry_id` is the graph id). With a second positional dictionary and
no keyword, that dictionary is the request body, sent as given. With any LangGraph keyword,
or `config` passed by keyword, the call is read as LangGraph's form; passing a body and keywords together is refused. The JavaScript client reads a request whose `config` holds only `configurable` the same way, so the same LangGraph call sends the same request from both. A dictionary passed positionally stays the plain body, whatever its `config` holds. An unknown keyword raises `TypeError` naming it before any request, and `None` counts as not given.

```python
assistant = client.assistants.create(
    "support", name="Concise", description="Short answers", metadata={"team": "docs"},
    config={"configurable": {"instructions": "Answer briefly."}})
client.assistants.update(assistant["id"], config={"configurable": {"instructions": "Answer in two lines."}})
```

`name` is the entry id when left out. In `config["configurable"]`, the keys `model`, `instructions`,
`tools` and `nodes` set those assistant settings and every other key becomes its flat
`configurable` settings; `metadata` is the version's metadata and `context` its run context
(`config["context"]`, checked against the entry's context schema: an entry without one refuses a
context with 422 `invalid_context`).

On `create`, `assistant_id` is the new assistant's id (sent as the server's `id`): 1–128 of
`A-Z a-z 0-9 _ : . -`, not starting with a dot or dash (the server makes one when it is left out).
The server's answer is returned as it comes: the assistant (201); when the id is taken,
`if_exists="raise"` (the default) is a 409 `preset_exists`, and `if_exists="do_nothing"` is that
assistant as it is (200, under `omega dev` and under `omega serve` without authorization
functions), or the same 409 `preset_exists` under `omega serve` with authorization functions. A
deleted assistant's id can be used again.

On `update`, each keyword makes the next version. `config`, when given, is the whole configuration;
without it the latest version's configuration is kept and `metadata` or `context` set its own.
`name` and `description` rename and describe the assistant, and `graph_id` moves it to that entry:
the configuration is checked against the new entry, a missing entry is a 404 `entry_not_found`,
and the assistant stops being its old entry's default. Each version records the assistant's name,
description and entry with it (`name`, `description` and `entryId` on each version), and
`activate` or `set_latest` bring back the ones that version recorded. A version saved by an
earlier server has `None` for each and changes none of them. On `omega serve` with an auth policy,
a move (by `graph_id`, or by activating a version recorded on another entry) needs the create
decision on that entry. A run that names an assistant moved away from its entry, "Run again"
included, is a 409 `preset_moved` that names both entries.

```python
pro = client.assistants.create("support", assistant_id="support-pro", if_exists="do_nothing", name="Pro",
                               context={"tier": "pro"})
client.assistants.update(pro["id"], name="Pro desk", graph_id="desk")
```

A malformed value (an `assistant_id` that breaks the rule, an `if_exists` other than the two, a
`context` that is not a dict, an empty `name`) or a `config` key other than `configurable` raises
`RemoteAgentError` with code `invalid_request` before any request.


### Read an assistant's graph and schemas

Use LangGraph-style assistant reads when you have an assistant id rather than an entry id:

```python
graph = client.assistants.get_graph("as_1", xray=2)
schemas = client.assistants.get_schemas("as_1")
```

`get_graph(assistant_id, xray=0)` and `get_schemas(assistant_id)` each make two
sequential GET requests: first `/studio/v1/presets/{assistant_id}`, then
`/studio/v1/entries/{entryId}/graph` or `/studio/v1/entries/{entryId}/schemas`,
using the assistant dictionary's `entryId` key. The second JSON response is
returned unchanged, not converted into a LangGraph Graph object. An assistant
configures runs; it does not replace its entry's graph. `omega_client.types`
exports the `GraphDocument` and `EntrySchemas` TypedDict result types, also used
by the existing entry-based methods.

`xray` behaves exactly as in `client.graph(entry_id, xray=...)`: a positive
number is sent only on the graph request, while zero and negative values send
no `xray` query. `True` sends `xray=true`, and `False` omits it. The server
validates any supplied depth.

An empty or non-string assistant id raises `RemoteAgentError` with
`invalid_request` before any request. A response that is not a dictionary with
a non-empty string `entryId` key raises `invalid_response` after the first read.
A refusal of either request stops the call and preserves its status, code and
details; nothing is retried, including on 503. If you already have an entry id,
use `client.graph(entry_id)` or `client.schemas(entry_id)` for a single request.

The asyncio facade exposes both names with the same results and request sequence:
`await client.assistants.get_graph(assistant_id, xray=2)` and
`await client.assistants.get_schemas(assistant_id)`.

### Read an assistant's subgraphs

`assistants.get_subgraphs(assistant_id, *, namespace=None, recurse=False)` returns
an `AssistantSubgraphs` dictionary keyed by each visible node with a non-null
subgraph. Each `AssistantSubgraph` value flattens the descriptor and adds `nodes`
and `edges` whose `parentId` equals that node's id. Collapsed and empty descriptors
are included; descriptor extensions and child records are preserved. These public
result types live in `omega_client.types`. This is **graph structure, not
per-subgraph schemas**: this client reads `graph?xray=` only. Studio's
`GET /studio/v1/entries/{entryId}/subgraphs[/{namespace}]` route answers the per-subgraph state schema and tools.

```python
subgraphs = client.assistants.get_subgraphs("as_1", namespace="research", recurse=True)
for node_id, subgraph in subgraphs.items():
    print(node_id, subgraph["nodes"], subgraph["edges"])
# Async: subgraphs = await async_client.assistants.get_subgraphs("as_1", recurse=True)
```

The call resolves the assistant's `entryId`, then reads its graph with `xray=1`.
With `recurse=True`, an advertised `xray.available > 1` causes exactly one more
graph read at that depth; only the final document is used. `namespace` matches an
exact node id, plus colon-delimited descendants when recursing; an unknown
namespace returns `{}`. A non-empty string assistant id, a string-or-`None`
namespace and a boolean recurse are required before any request; unknown keywords
are rejected. Errors propagate unchanged without retries or partial results.
The asyncio facade exposes the same method and validates when awaited.

### Prune threads

```python
result = client.threads.prune(["thread-1", "thread-2"], strategy="delete")
print(result["deleted"], result["skipped"], result["prunedCount"])
```

`threads.prune(thread_ids, *, strategy="delete")` sends one POST to
`/studio/v1/threads/prune` and returns the body unchanged. Supply a list of
1–100 distinct nonempty strings. Invalid IDs and a strategy other than `delete`
or `keep_latest` raise `ValueError` before any request; unknown options raise
`TypeError`.

Threads are pruned independently, not all-or-nothing. `deleted` and `skipped` each
keep request order; skips use `thread_busy` or `thread_not_found` (including
unauthorized threads), and with `delete`, `prunedCount` equals `len(deleted)`. No
automatic retries occur.

`strategy="keep_latest"` (LangGraph's) keeps each thread and its newest checkpoint,
and removes older checkpoints: older runs that ended go whole, and the newest run
keeps its steps and its last checkpoint, so `get_state` answers as before,
`get_history` returns the one checkpoint, and Continue, a fork or a rerun work from
it. A waiting or paused older run keeps its checkpoints, and so does a newest run
waiting at an interrupt; runs the project's own run store holds are kept too. The
answer's `pruned` lists each thread kept (`checkpointId`, `deletedRunIds`,
`keptRunIds`, `removedCheckpoints`, `keptCheckpoints`); `deleted` is empty and
`prunedCount` equals `len(pruned)`. A bridge thread or an Omega Agents session is
skipped with `checkpoint_not_prunable`.

```python
trimmed = client.threads.prune(["thread-1"], strategy="keep_latest")
print(trimmed["pruned"], trimmed["skipped"])
```
The asyncio facade has the same signature and validation:
`await async_client.threads.prune(["thread-1"], strategy="delete")`.

### Read thread state and history

`threads.get_state(thread_id)` and
`threads.get_history(thread_id, *, limit=None, before=None, metadata=None, checkpoint=None, select=None)` are LangGraph's
names for `threads.state` and `threads.history`. Each sends the same single
GET to `/studio/v1/threads/{thread_id}/state` or
`/studio/v1/threads/{thread_id}/history`, with bearer authorization and no body.
`get_state` answers the state and `get_history` a list of ThreadState, as `langgraph-sdk` does;
`history` is the Omega form and keeps the page.

```python
current = client.threads.get_state("thread-1")
if current["state"] is not None:
    print(current["state"]["values"])
history = client.threads.get_history("thread-1", limit=20)
print(history[0]["values"], history[0]["checkpoint"])
page = client.threads.history("thread-1", limit=20)
print(page["items"], page["before"])
```

`get_state` answers `omega_client.types.ThreadState`: `threadId`, `runId` and `state` (the latter two are `None` before the
thread's first run) with LangGraph's ThreadState keys beside them: `values`, `next`, `checkpoint`, `parent_checkpoint`,
`created_at`, `metadata`, `tasks` and `interrupts`. A key the response already holds is kept (a bridged Python LangGraph graph
sends its own `native` view, and `checkpoint`, `parent_checkpoint`, `created_at`, `metadata`, `tasks` and `interrupts` come from
it); the others come from the state. A checkpoint reference built here is `{"thread_id", "checkpoint_ns": "", "checkpoint_id",
"checkpoint_map": {}}`, the same as the JavaScript client's, and `get_state(thread_id, item["checkpoint"])` takes it back.

`get_history` answers a list of `omega_client.types.ThreadHistoryState`, newest first, one per checkpoint of the page:
`values` (the checkpoint's state), `next`, `tasks`, `interrupts`, `created_at`, `checkpoint`, `parent_checkpoint`
and `metadata` (`source`, `step`, `run_id` and the run's own start metadata). A bridged Python graph's items are its native
LangGraph views. Otherwise `tasks` and `interrupts` are empty lists (a checkpoint of this server records neither), and
`parent_checkpoint` is the next older item of the page, `None` for the page's last. The list has no cursor: for an older page
pass the last item's checkpoint as `before` (`before=history[-1]["checkpoint"]`), or use `history`, whose page is a dictionary
with `order: "newest_first"`, `items` and `before` (`HistoryPage`). `select` keeps the named fields of each item, and
`values.<key>` one key of `values`. Omitted or `None` page values send no query parameters, leaving the
server's defaults intact (limit 20, allowed range 1–200). The server validates page values.

The `interrupts` of a state are `{"value", "id"}`, one per interrupt that waits, and each `id` is the row id of
`interrupts.list` (`GET /studio/v1/interrupts`), so `interrupts.resolve(id, ...)` answers it and `command={"resume": {id: answer}}`
resumes the run. By kind of pause:

| Pause | `value` | `id` |
| --- | --- | --- |
| Bridged LangGraph `interrupt()` | The value passed to `interrupt()`, unwrapped (from the native view's `interrupts`). Parallel interrupts are one entry each. | `<run id>:wait:langgraph:id:<interrupt id>` |
| Tool approval | The approval request (`kind: "approval"`, `approvalId`, `reason`). | `<run id>:approval:<approvalId>` |
| Native wait | The wait (`kind: "wait"`, `resumeKey`, `reason`). | `<run id>:wait:<resumeKey>`; a wait that comes back in a loop has `<resumeKey>#pass<n>` as its key, and one that waits again after it was answered or withdrawn ends in `#<n>`. |

Where the interrupts list cannot be read, an entry keeps the store's base id (the form in the table without a `#` suffix).
`command={"resume": ...}` answers a bridged interrupt or a wait with its answer, and an approval with a decision: `"approve"` or
`"reject"`, `True` or `False`, or `{"decision": "approve" | "reject", "reason": ...}` (also `{"approved": bool}`); any other answer
to an approval raises `RemoteAgentError` `invalid_request` before an answer is sent.

`get_state(thread_id, *, checkpoint=None, checkpoint_id=None, subgraphs=False)`
and `state(thread_id, *, checkpoint_id=None, subgraphs=False)` can read a checkpoint belonging to
the thread, for example `client.threads.get_state("thread-1", checkpoint_id="cp-1")`.
A `checkpoint` dict accepts `checkpoint_id` or `checkpointId`; all supplied ids
must match. Omitting the checkpoint (or passing `None`) keeps the query-free request.
Blank ids, conflicting aliases and a `subgraphs` that is not `True` or `False` raise `ValueError` locally.
`subgraphs=True` adds `subgraphs` (or `subgraphsUnavailable` for a run kind that records no child workflows) to the
result: the waiting or failed child states of the selected checkpoint, which is the one named by `checkpoint_id` or
`checkpoint`, else the newest run's last. `subgraphs=False` returns the unchanged state. Unknown state keywords or positional options raise
`TypeError` before dispatch. `get_history` takes keyword-only `limit`, `before`,
`metadata` and `checkpoint`: `metadata={"run_id": run_id}` keeps the items whose
metadata (`source`, `step`, `run_id` and the run's own start metadata) holds every
key with an equal value, and `checkpoint="cp-1"` (or `{"checkpoint_id": "cp-1"}`)
starts the page at that checkpoint; `checkpoint` with `before`, a bad value and
other extras raise before dispatch. Server refusals retain their
`RemoteAgentError` status, code and details. Neither alias retries, including
on 503, or automatically fetches another page. The original `state` and
`history` names remain available.

`update_state(thread_id, values, *, as_node=None, checkpoint=None, checkpoint_id=None)` names the checkpoint to write at
with `checkpoint_id`, or with LangGraph's `checkpoint` dict: `checkpoint={"checkpoint_id": "cp-1"}` (or `checkpointId`,
with an optional `checkpoint_ns`). Both are sent as `checkpointId`; ids that differ, an unknown key or a blank id raise
`ValueError` before dispatch.

A `checkpoint_ns` selects a subgraph, by the namespace `get_state(..., subgraphs=True)` reports (`node`, or
`parent:child`); "" is the thread's own graph. `get_state(thread_id, checkpoint={"checkpoint_ns": "research"})` returns
that child's state (map items need the child's `checkpoint_id` too); `get_history(thread_id, checkpoint={"checkpoint_ns":
"research"})` lists its checkpoints, each item with `checkpointNs`; and `update_state(..., checkpoint={"checkpoint_id":
child_checkpoint, "checkpoint_ns": "research"})` writes into that child at one of its checkpoints, as a new paused
run whose child resumes from the edit. A namespace at any depth (`parent:child`, `parent:child:leaf`) works the same way: its finished-step
checkpoints are listed by `get_history` and written by `update_state` (`as_node_required` when two nodes finished in that step). A namespace with no
checkpoint id is sent as given, as LangGraph's `update_state` takes it: the write lands on the newest writable checkpoint
of that namespace (one after a step with a next step), and a namespace with none answers 404 `checkpoint_not_found`. A
map's items need the child's `checkpoint_id` to pick one. A `checkpoint` dict with neither an id nor a non-empty
`checkpoint_ns` raises `ValueError`.

The answer carries the new checkpoint as `checkpoint`, with `checkpoint_map: {}`. `values` is the state to write: a dict, or a list of one dict; unlike the JavaScript
client's `updateState`, there is no options object in its place, so a state with a key named `values` is not ambiguous here. The Python client has no `patch_state`; change a thread's metadata with `threads.update(thread_id, metadata=...)`, which replaces it.

The asyncio facade exposes the same names and behavior as
`await client.threads.get_state(thread_id)` and
`await client.threads.get_history(thread_id, limit=20)`. Validation runs when
awaited, before dispatch.

### Evaluate a stored run

`runs.evaluate(run_id, request)` scores a terminal stored run **without executing
it again**. It sends one `POST /studio/v1/runs/{run_id}/evaluations` with the
request unchanged and returns the persisted evaluation from the 201 response.
Supply `{"evaluators": evaluators}`, with one to twenty inline evaluator
definitions or registry references supported by the server. The server
validates them and pins the resolved evaluators in the result.

```python
# Given a stored run id and evaluator definitions or references for this server:
evaluation = client.runs.evaluate(run_id, {"evaluators": evaluators})
print(evaluation["score"], evaluation["passed"], evaluation["judges"])
history = client.runs.evaluations(run_id)
print(history["evaluations"])
```

`runs.evaluations(run_id)` makes one GET to the same path and returns the
`{"protocol": ..., "evaluations": [...]}` dictionary unchanged, not a bare list.
History is newest first, with timestamp ties kept in the server's insertion
order, and is empty before the first evaluation. Deleting the run deletes its
evaluations. Python's `run_id` is an encoded URL segment, not a renamed body
field; request and response fields keep the protocol's spelling, such as `runId`
and `createdAt`.

An empty or non-string run id, or a non-dictionary evaluation request (including
`None` and lists), raises `RemoteAgentError` with `invalid_request` before any
request. The server validates the request's fields. Neither method retries,
including after a 503 or a lost response, and neither sends an idempotency key.
Server refusals retain status, code and details: 404 `not_found`, 409
`run_not_terminal` or `run_not_scorable`, and 422 `invalid_experiment`, including
`details["path"]`.

`omega_client.types` exports `RunEvaluationRequest`, `RunEvaluation` and
`RunEvaluationList` TypedDicts. Nested evaluator and judge records remain JSON
dictionaries, passed through unchanged. The asyncio facade exposes the same
methods and validation when awaited:

```python
# Inside an async function, with a client from omega_client.aio.async_connect:
evaluation = await async_client.runs.evaluate(run_id, {"evaluators": evaluators})
history = await async_client.runs.evaluations(run_id)
```

### List runs by status

`runs.list(*, thread_id=None, status=None, limit=None, offset=None, trace_id=None)` supports
LangGraph-style status filtering and paging. `trace_id` keeps the runs of one trace (a non-empty
string of at most 256 characters, counted in UTF-16 units as the server counts them); it filters across threads, so it is refused with `thread_id`
before any request. The result stays a `RunList` dictionary, not a bare list:

```python
page = client.runs.list(thread_id=thread["id"], status="failed", limit=10, offset=10)
for run in page["runs"]:
    print(run["id"], run["status"])
```

Studio filters by `status` before applying `offset` and `limit`, then returns the
matching runs newest first. `page["total"]` counts all matches before paging; use
`page["nextOffset"]` as the next request's `offset`, or stop when it is `None`.
An offset past the end returns an empty `runs` list and preserves the total.

The client makes one `GET /studio/v1/runs`, or `GET /studio/v1/threads/{thread_id}/runs`
when `thread_id` is set. With `status`, `limit` and `offset` all omitted or `None`,
the request has no query parameters and returns all runs in scope. Otherwise:

- `status` accepts one of `succeeded`, `failed`, `waiting`, `running`, `paused`,
  `interrupted`, `cancelled` or `queued`, or a non-empty list or tuple of distinct
  statuses to keep runs in any of them, for example `status=["failed", "cancelled"]`.
  A sequence is sent as one comma-separated `status` value in the given order; a
  single status is sent as before. A bare string is one status, not a sequence of
  characters. An empty sequence, a duplicate, a member that is not a string, an
  unknown status, and a set, mapping or iterator raise `RemoteAgentError` with code
  `invalid_request` before dispatch. LangGraph's `runs.list` takes one status.
- `limit` is an integer from 1 to 1000 (default 10); `offset` is an integer from
  0 to `2**53 - 1` (default 0). Invalid values, including booleans and floats,
  raise `RemoteAgentError` with code `invalid_request` before dispatch.
- The client sends these options as query parameters and returns the server's
  page unchanged. A response without a `runs` list raises `invalid_response`.
  Server errors retain their status, code and details; the client does not retry.

The asyncio facade accepts the same keyword options and returns the same shape:
`page = await client.runs.list(status="failed", limit=10, offset=0)`.
Validation happens when awaited, before any request.

### LangGraph count names

- `threads.count(**filters) -> int` posts the filters to
  `POST /studio/v1/threads/count` once and returns the server's count. Filters
  are `search`, `entry`, `status`, `metadata`, `values` and `ids` (1 to 100 distinct thread ids in the server's id format);
  `None` leaves a filter out. Supplying `limit`, `offset`, `sort`, `order`,
  `select`, `extract`, any other name, or a filter of the wrong type raises
  `ValueError` before any request. A missing count, boolean, negative integer
  or other non-integer count raises `RemoteAgentError` with code
  `invalid_response`.
- `threads.search` is LangGraph's search and answers the list of threads, as `langgraph-sdk` and `runs.list` do, with `sort_by`
  and `sort_order` for `sort` and `order` (`sort_by` takes `updatedAt`, `createdAt`, `name`, `id` or `status`, and langgraph-sdk's `updated_at`, `created_at` and `thread_id`; `state_updated_at` is refused); `threads.list` is the Omega form and answers the page (`threads`, `total`,
  `nextOffset`), which is where the total and the next offset are. A `status` of `search` takes LangGraph's
  `interrupted` as the Omega statuses it covers, `interrupted`, `paused` and `waiting`, sent in one request; `list` and `count` send the one
  status given. Any other status is sent as given.
  Against `langgraph dev` and langgraph-sdk 0.4.14 on the same graph (`packages/sdk/examples/threads-oracle-python.test.mjs`): `get_state` lists a
  waiting thread's interrupts and tasks in the same shape, and `get_history` answers a list of ThreadState with every key of the SDK's type.
  The differences: `langgraph dev` adds top-level `checkpoint_id` and `parent_checkpoint_id` to each state, which the SDK's type does not have and
  this client does not send; it omits the checkpoint's `checkpoint_map`, which this server sends (a dict, or `None` for a bridged LangGraph
  checkpoint); it sorts by `state_updated_at`, which this client refuses; and `runs.cancel` of a run waiting at an interrupt answers 404
  there (the run is finished) while this server cancels it and answers the cancelled run.
- `threads.search(values=..., extract=...)`, `threads.list` and `threads.count` accept `values`, a dict matched key by key
  against each thread's current state values; `search` and `list` also accept `extract`, a dict of 1 to 10
  alias -> dot path strings returned as each thread's `extracted` (`None` where a path is missing). On `search` and
  `list`, a non-dict `values` or an `extract` that is not a dict of at most 10 string -> string entries raises
  `RemoteAgentError` with code `invalid_request` before any request; on `count`, a non-dict `values` or any `extract`
  raises `ValueError`; the server answers other alias and path
  problems (an empty extract, a bad alias or an empty path) with a 400 `invalid_request`. When the run `threads.get_state`
  would use has no records, `get_state` answers `not_found`, while `values` and `extract` read the next-older readable
  run; a thread with no readable run has `values` `{}` and each `extract` path `None`.
- `threads.search(ids=..., select=...)`, `threads.list` and `threads.count` accept `ids`, a list or tuple of 1 to 100
  thread ids (`search` and `list` send them comma-joined without duplicates; `count` sends them as a list in its
  POST body); `search` and `list` also accept `select`, a list of `types.THREAD_FIELDS` names (`id` is always
  returned), answering `ThreadSelected` threads (`search` a list of them, `list` the page). On `search` and `list`, malformed `ids` or an unknown `select` field
  raises `RemoteAgentError` with code `invalid_request` before any request; on `count`, malformed `ids` or any
  `select` raises `ValueError`.
- `crons.count(*, entry=None, thread_id=..., paused=None, enabled=None) -> int` sends one
  `POST /studio/v1/crons/count` with the supplied `entry`, `threadId` and `paused`
  filters (`{}` when none) and returns the server's `count`. `enabled` is
  LangGraph's name for the opposite of `paused` and is sent as `paused`; giving
  both raises `ValueError`.
  An entry or thread id must be a non-empty string and `paused` or `enabled` a boolean;
  `entry=None`, `paused=None`, `enabled=None` or an omitted `thread_id` leaves that filter off;
  `thread_id=None` matches only unbound crons. The server has
  no unbound-only filter, so `thread_id=None` pages `POST /studio/v1/crons/search`
  by 100, oldest first (`createdAt` ascending), and counts crons whose own
  `threadId` is null. Invalid filters raise
  `ValueError` before any request; a count that is not a non-negative integer
  raises `RemoteAgentError` with `invalid_response`.

```python
matching_threads = client.threads.count(status="idle", metadata={"team": "ops"})
entry_crons = client.crons.count(entry="echo")
unbound_crons = client.crons.count(entry="echo", thread_id=None)
```

Both LangGraph names are available through the asyncio facade with the same
arguments and integer results: `await client.threads.count(status="idle")` and
`await client.crons.count(entry="echo", thread_id=None)`. Validation errors are
raised when awaited, before dispatch. Neither method retries, including on 503;
server refusals remain `RemoteAgentError` with their original `status` and `code`.

### Create a cron with an assistant id

`crons.create(assistant_id, *, schedule, input=None, metadata=None, webhook=None, webhook_context=None, multitask_strategy=None, durability=None, timezone=None, on_run_completed=None, enabled=None, checkpoint_during=None, stream_mode=None, stream_subgraphs=None, stream_resumable=None)` and `crons.create_for_thread(thread_id, assistant_id, *, same keywords)` read the assistant's entry once with `assistants.get` and send it with the assistant as the cron's `preset`; `timezone` is an IANA name or a `zoneinfo.ZoneInfo`, sent as its key, `datetime.timezone.utc` is sent as `"UTC"`, and any other `tzinfo` with no IANA `key` (such as a fixed offset or a pytz zone; pass an IANA name or a `zoneinfo.ZoneInfo` instead) raises `ValueError` before any request; `on_run_completed` also sets `newThread` on `create`.

- `enabled=False` creates the cron paused (`"paused": true` on the wire): it has no next run and fires nothing until `crons.resume`. `enabled=True` creates it running. On `crons.update`, `enabled=False` pauses and `enabled=True` resumes. Give `enabled` or `paused`, not both.
- `checkpoint_during` is sent as `durability`: `True` as `"async"` (checkpoints are saved during the run, as LangGraph maps it) and `False` as `"exit"`. Give `durability` as well only when it agrees.
- `stream_mode` (a mode or a list of modes), `stream_subgraphs` and `stream_resumable` are carried into the run each firing starts, and the run reports them under `policy.streamMode`, `policy.streamSubgraphs` and `policy.streamResumable`.
- `end_time` (a `datetime` or an ISO 8601 string) stops the schedule: no firing is due at or after it. `config` (only `configurable`) and `context` ride each firing's run as `metadata.configurable` and `metadata.context`. `interrupt_before` and `interrupt_after` are node lists, sent as the run's `breakpoints`. A wrong value for any keyword above raises `ValueError` naming it before any request.
- `crons.update` also takes `end_time` (`None` clears it), `config`, `context`, `interrupt_before`, `interrupt_after`, `webhook` (`None` clears it), `durability`, `multitask_strategy` and `on_run_completed` (only on a cron created with `on_run_completed`; the server refuses it on another). Unlike LangGraph, `update(webhook=None)` clears the webhook and `update(input=None)` sets the input to null.
- `crons.search` and `crons.count` take `assistant_id` (the assistant a cron was made from, or the entry it runs); `crons.search` takes `select`, a list of cron fields (`metadata` and `updatedAt` show only when selected). `payload` cannot be selected: a cron's run input is not shown.

`create_for_thread` raises `ValueError` for `on_run_completed`, because a thread's cron has no new thread per firing. A dict as the first argument, or `body=`, keeps the body form; the body also takes `paused`, `streamMode`, `streamSubgraphs` and `streamResumable`.

### Update a cron or run it now

```python
cron = client.crons.create({
    "entry": "echo",
    "schedule": "0 9 * * *",
    "timezone": "UTC",
    "input": "Send the daily summary.",
})
updated = client.crons.update(
    cron["id"],
    schedule="0 10 * * *",
    timezone="Europe/Berlin",
    input={"message": "Send the revised summary."},
    metadata={"team": "ops"},
)
run = client.crons.run(cron["id"], idempotency_key="manual-summary-1")
print(run["id"], run["status"])
```

`crons.update(cron_id, *, paused=..., enabled=..., schedule=..., timezone=..., input=...,
metadata=..., stream_mode=..., stream_subgraphs=..., stream_resumable=...) -> Cron` sends one `PATCH /studio/v1/crons/{cron_id}` containing
**only the supplied fields**. `enabled` is LangGraph's name for the opposite of
`paused`: `enabled=False` is sent as `paused: true`. `timezone` may also be a
`zoneinfo.ZoneInfo`, sent as its IANA key. The stream fields are checked as in a create and are carried into each later firing's run (the update call itself does not stream); `enabled=None` and a `None` stream field count as not given. Omitted fields stay unchanged. Supplied `input` and
`metadata` replace their previous values; they do not merge. `input=None` sends
JSON null, and `metadata={}` clears the user-supplied metadata. `paused=False` is
sent as a boolean, not omitted. `pause(cron_id)` and `resume(cron_id)` still send
only `paused=True` and `paused=False`, respectively. `enabled=` is LangGraph's name for the
opposite: `enabled=False` sends `paused: true` and `enabled=True` sends `paused: false`; give one of them.

Calling `update` without fields raises `ValueError` before any request. A supplied
`paused` or `enabled` must be a boolean (giving both raises), `schedule` and `timezone` must be non-empty strings
(or, for `timezone`, a `tzinfo` with an IANA name),
and `metadata` must be a dictionary; invalid values also raise `ValueError`
before dispatch. Only `input` accepts an explicit `None`. The server validates
schedule syntax, timezone names and run input constraints. Changing the schedule
or timezone recomputes the next firing time; it stays null while paused. The
returned `Cron` dictionary is the server's view, which does not include input.

`crons.run(cron_id, *, idempotency_key=None) -> Run` sends one
`POST /studio/v1/crons/{cron_id}/run` with the JSON body `{}`. It starts a background
run using the cron's saved configuration, even while the cron is paused. It does
not resume the cron or change its next firing time, last-run fields or firing
records. The response is the started `Run`, not the cron or a completed result;
use `client.runs.join(run["id"])` to wait for it.

The Python name `cron_id` selects the URL segment, which is percent-encoded.
`idempotency_key` maps to the `Idempotency-Key` header, not a body field; omitting
it or passing `None` sends no such header. Use a printable key of at most 255
characters. Reusing the same key for the same cron asks the server for the first
run instead of starting another. Responses retain the protocol's field names,
such as `id`, `threadId` and `preset`.

Neither method retries, including on 503 or a lost response. Server refusals
remain `RemoteAgentError` with their original `status`, `code` and `details`.
Starting a cron now, or replacing its input or metadata, also requires the
server's permissions for creating the run; permission to update a cron alone is
not sufficient.

The asyncio facade exposes both methods with the same arguments and results.
Validation errors are raised when awaited, before dispatch.

```python
from omega_client.aio import async_connect

async_client = async_connect("https://agent.example.com", "YOUR_BEARER_TOKEN")
# Inside an async function, using an existing cron id:
updated = await async_client.crons.update(cron["id"], input=None, metadata={})
run = await async_client.crons.run(cron["id"], idempotency_key="manual-summary-2")
```

### Search crons

`crons.search(*, entry=None, thread_id=..., paused=None, enabled=None, sort_by=None, sort_order=None, limit=10, offset=0)`
sends `POST /studio/v1/crons/search` and returns the list of unchanged cron dictionaries, not the envelope:

```python
crons = client.crons.search(entry="echo", paused=False, sort_by="next_run_at", sort_order="asc", limit=10)
```

Filters are those of `crons.count`, `enabled` included. `sort_by` is `createdAt` or `nextRunAt` (also
spelled `created_at`, `next_run_at` and LangGraph's `next_run_date`) and `sort_order` is `asc` or `desc`; `None`
leaves the server's default (`createdAt`, `desc`: newest first). Before this
release search returned crons oldest first; pass `sort_order="asc"` for that
order. The body always carries
`limit` and `offset` and carries the other fields only when supplied. `limit` is
an integer from 1 to 1000 and `offset` an integer from 0 to 2**53 - 1; booleans
and floats are not accepted. A limit above 100 is requested in successive pages
of 100, stopping when the limit is met, a page comes back short or the reported
`total` is reached. `thread_id=None` is a client rule: the client pages the
search route by 100 with the other filters and sort, keeps crons whose own
`threadId` is null and returns `[offset, offset + limit)` of those. A read of
more than one page is not a snapshot: each page is a separate request, so a cron
created, deleted or rescheduled between pages shifts the later ones. A cron
already returned (same `id`) is not returned again, but one can be missed. Invalid
options raise `ValueError` before any request; a response without a `crons`
list raises `RemoteAgentError` with `invalid_response`.

The asyncio facade takes the same arguments and returns the same list when awaited:
`await client.crons.search(entry="echo", thread_id=None, limit=10, offset=0)`.
Validation happens when awaited, before dispatch. Search never retries, including
on 503; server refusals keep their `RemoteAgentError` status, code and details.

### Breakpoints

Pause before or after nodes of the entry's top-level graph. Use actual node IDs;
this example assumes the thread's entry declares `review` and `summarize`.

```python
run = client.runs.create(
    {"input": "Prepare a summary."},
    thread_id=thread["id"],
    interrupt_before=["review"],
    interrupt_after=["summarize"],
)
current = client.runs.get_breakpoints(run["id"])
updated = client.runs.set_breakpoints(run["id"], before=["review"], after=[])
# Clear both lists while the server still allows changes to this run.
cleared = client.runs.set_breakpoints(run["id"])
```

`get_breakpoints(run_id)` reads `/studio/v1/runs/{run_id}/breakpoints`.

A run's memory and drift: `runs.get_memory(run_id)`, `runs.create_memory(run_id, {"content": ..., "tags": [...], "scope": ...}, idempotency_key=None)`, `runs.delete_memory(run_id, record_id, idempotency_key=None)` and `runs.drift(run_id)` (also async) return the server's JSON unchanged (`RunMemory`, `RunMemoryCreated`, `RunMemoryDeleted` and `RunDrift` in `omega_client.types`), send one request and do not retry; arguments the server would refuse raise `RemoteAgentError` (`invalid_request`) first.
`set_breakpoints(run_id, *, before=None, after=None)` replaces both lists with a
PUT to the same route. An omitted side, `None`, or `[]` sends an empty list; it
**clears that side**, rather than preserving its old value. Both methods return a
`RunBreakpoints` dictionary (`omega_client.types`) with `runId`, `breakpoints`
(the `before` and `after` lists), and the server's `live` flag.

The keyword-only `interrupt_before` and `interrupt_after` options also work on
`runs.wait` and `runs.stream`. They set `body["breakpoints"]["before"]` and
`body["breakpoints"]["after"]`, respectively, only for sides supplied with a
non-`None` value. `[]` explicitly sets an empty list. You may supply one side in
the body and the other as a keyword. Supplying the same side in both places
raises `ValueError` before any request, even if the body's value is `[]` or
`None`. The caller's body and lists are not mutated. With these keywords, the
body and any existing `breakpoints` field must be dictionaries.

Breakpoint keyword values must be lists of non-empty strings; invalid values
raise `ValueError` before dispatch. The server judges whether those node IDs are
valid: refusals remain `RemoteAgentError` with their `status` and `code`, including
404 for a missing run, 409 when replacing breakpoints on an ended run, and 422
with `breakpoint_unknown_node` for an unknown node or a run that has no steps
that support breakpoints. In a native workflow, you can pause before a top-level
entry node or after a top-level terminal node. If no steps remain, Continue
returns the saved output without running the terminal node again. Otherwise it
runs the remaining steps. Breakpoint reads and replacements, and run-start
requests, are not automatically retried, including on 503.

The asyncio facade exposes the same methods and options: await
`client.runs.get_breakpoints(run_id)`,
`client.runs.set_breakpoints(run_id, before=["review"], after=[])`, or a run start
with `interrupt_before`/`interrupt_after`. Validation errors are raised when the
call is awaited, before dispatch.

### LangGraph-style run calls

`runs.create`, `wait` and `stream` also take the call as langgraph-sdk 0.4.14 writes it: `runs.create(thread_id, assistant_id, *, input=..., metadata=..., ...)`, with `thread_id=None` for a stateless run. This form is used when `assistant_id` is given (or no body is). The body-dict form with `thread_id=` keeps working unchanged, and so do all its keywords.

- `assistant_id` is read with one `assistants.get`: an assistant is sent as the run's `preset`; when none has that id (404) it is sent as the `entry`, so a graph name works.
- `input` and `metadata` become the body fields; `on_completion="delete"|"keep"` is sent as `onCompletion` (stateless runs only); `headers=` adds request headers (the client's authorization stays its own).
- `durability` (`"sync"`, `"exit"` or `"async"`) is sent as given; on a LangGraph bridge entry `"async"` saves checkpoints in the background, and any other entry saves them as `"sync"`. `stream_resumable`, `feedback_keys`, `checkpoint_during`, and `stream_mode`/`stream_subgraphs` on `create` and `wait` are accepted and change nothing: a run's stream can be rejoined with `runs.join_stream(run_id, last_event_id=...)`.
- Refused before any request, naming the keyword: `config`, `context`, `checkpoint`, `checkpoint_id` (this server does not take them; an empty `config` or `context` is accepted) and `langsmith_tracing`, `strict_resume`, `version`, `params`.
- `runs.wait(thread_id, assistant_id, ...)` and `runs.join(thread_id, run_id)` (or any call with `raise_error=`) return the run's state values, as LangGraph does. A failed or cancelled run raises `RemoteAgentError` (`run_failed`); with `raise_error=False` the call returns `{"__error__": {"error": "RunError", "message": ...}}`. Called with a body dict, or `runs.join(run_id)`, they return the run view as before.
- `runs.get`, `join`, `delete`, `cancel` and `join_stream` take `(thread_id, run_id)` positionally or as `thread_id=`/`run_id=`; with a thread id they refuse a run on another thread (404, `run_not_found`, as the JavaScript client does) and `get` returns LangGraph's names (`run_id`, `thread_id`, `assistant_id`, `created_at`, `updated_at`) beside the server's own, as `runs.create(thread_id, assistant_id, ...)` does; the run id alone selects the run and returns the server's fields. `runs.cancel(run_id, "rollback")` keeps its Omega meaning (the second argument is the action). `headers=` and `params=` (extra query names, judged by the server) are sent on these reads and on `runs.list`; `cancel_on_disconnect=True` is refused (start the run with `on_disconnect="cancel"`).
- `runs.list(thread_id, *, status=..., select=[...])`: `status` accepts `success` (succeeded), `error` (failed) and `pending` (queued). `select` returns each run with only the named fields (`run_id`, `thread_id`, `assistant_id`, `created_at`, `updated_at`, `status`, `metadata`) under LangGraph's names and status names. With the thread id positional the answer is a list of runs, as in LangGraph (the server's fields beside LangGraph's names); `runs.list(thread_id=...)` and `runs.list()` keep the page object.
- `runs.cancel_many(status=...)` without `thread_id`, and `thread_id` together with `run_ids`, are refused by name (this server does not take them).

`runs.stream` and `runs.join_stream` in the LangGraph form (a thread id given with the run, or `thread_id=`) default to `stream_mode="values"` and no nested graph events. `stream_mode="messages-tuple"` is sent as is: the server streams LangGraph's `[message chunk, metadata]` pair for it.

`frame_view="langgraph"` on `runs.stream` and `runs.join_stream` gives LangGraph's framing in place of the server's: a first `metadata` part (`{"run_id", "attempt"}`), mode parts named as LangGraph names them (`messages-tuple` is `messages`; a nested graph's parts are `values|ns`; `values` data is the state itself), an `error` part (`{"error": "RunError", "message": ...}`) when the run failed or the stream reported an error, and a last `end` part with `None` data. `messages` parts keep the server's own shape, and frames outside the modes asked for are left out. Without `frame_view` the stream ends with `studio.end` and a stream error raises, as before.

## Streams

```python
stream = client.runs.stream(
    {"input": "Hello."},
    thread_id=thread["id"],
    stream_mode=["messages", "updates", "values"],
)
try:
    for part in stream:
        print(part["event"], part["data"])
finally:
    stream.close()
```

A stream yields `StreamPart(event, data, id)` named tuples, as langgraph-sdk does (`event, data, id = part`); a part also reads as the earlier `{event, id, data}` dictionary (`part["event"]`, `dict(part)`, equality with a dict). JSON event data is decoded; other data remains text. `runs.stream` starts its run on the first read, as LangGraph's does: no request is sent before it, a refused create raises from that read, and `tools` and `lifecycle` modes, which Omega does not have, raise at the call. `stream.run` holds the run once it has started; `stream.last_event_id` holds the last delivered ID. Reopen with `runs.join_stream(run_id, last_event_id=cursor)` to resume an existing run without another POST.

With `stream_mode`, `stream_subgraphs=False` (LangGraph's name; `subgraphs=False` is the same switch) leaves out nested graphs' events on `runs.stream` and `runs.join_stream`. Unlike LangGraph, whose default is `False`, nested events are included when neither is given. Pass one name, not both; a bad value raises before any request.

`runs.create`, `runs.wait` and `runs.stream` take LangGraph's `on_run_created`: a callable called once with `{"run_id": ..., "thread_id": ...}` (`RunCreateMetadata` in `omega_client.types`; `thread_id` is `None` for a stateless run) as soon as the run is known. For `create` and `stream` that is when the start answers (before the stream opens). `wait` sends its start with `Prefer: respond-early`, and so do `runs.rerun` and `threads.chat.send`, `edit` and `retry` without `background=True`: the server sends the `200` head as soon as the run exists, with `Content-Location: /studio/v1/runs/{id}` and, for a thread run, `Studio-Thread-Id`, and the body when the run stops. `wait` calls it from that head, while the run goes on and before `wait` returns, as LangGraph's Python client does. A run that cannot be answered after the head comes as the error document `{"status": ..., "error": {...}}` (`StudioRunStartFailure`) in the body, and the call raises the same `RemoteAgentError` (`status`, `code`, message, `details`) as for that status without the opt-in, such as `503 worker_exited` or `500`. Waiting calls that do not send the opt-in get no early head, and `on_run_created` is not called from a head on those paths: `runs.continue_run`, `runs.resume`, `runs.fork`, `interrupts.resolve`, and a command resume through the interrupt routes answer once, when the run stops, and `create` and `stream` call it when their start answers. A `200` head followed by a body that ends with no data raises `RemoteAgentError` `invalid_response` with status `200`. After the head the read of the body has no timeout, so a run that takes longer than `timeout` still answers, as in the JavaScript client. A server that does not know the token answers once, when the run stops, and the ids are read from the body instead (a start accepted `queued` is reported before the wait begins). It is called once, from the head or else the body. With a `command` resume it gets the resumed run. Anything not callable raises `RemoteAgentError` `invalid_request` before any request. So does an `async def` on the synchronous client, which would not run it; the asyncio client (`omega_client.aio`) awaits an `async def` on the event loop and goes on once it has finished (a plain callable is called from the worker thread). An error the callable raises ends the call with a `RemoteAgentError` with code `callback_failed`, the original error as `__cause__`, and the run that started in `error.run_id` and `error.thread_id` (`None` for a stateless run; both are `None` on every other error): the run started and goes on, so those ids are how to read it (`runs.get`, `runs.join`) or stop it (`runs.cancel`). `wait` does not join the run after a failed callback.

A run stream yields `studio.end` and stops; `studio.error` raises `RemoteAgentError`. A thread stream continues across both events. Dropped reads resume with `Last-Event-ID`, with a finite consecutive-drop budget; frames and heartbeats reset that budget. HTTP refusals and redirects are terminal, except that 502/503/504 during a reconnect count as drops. Close a stream when stopping early; each stream can be iterated once.

For asyncio code, `from omega_client.aio import async_connect` and `client = async_connect(url, token, timeout=45)` gives the same resources and methods, each awaited: `await client.runs.wait(...)`, `await client.store.get_item(...)`. Like `connect`, `async_connect` sends no request. `runs.stream`, `runs.join_stream` and `threads.stream` are plain calls, as in langgraph-sdk: `async for part in client.runs.stream(...)` opens the stream when the first part is read. They can still be awaited, `stream = await client.runs.stream(...)`, which gives an async iterator with the same `run` and `last_event_id`; use `async with contextlib.aclosing(stream)` or `await stream.aclose()` when stopping early. Each call runs the synchronous client in a worker thread, with the same results and `RemoteAgentError`, and nothing is retried. Cancelling the awaiting task raises `CancelledError` at once, but the worker finishes the call it is in, in the background; a cancelled `runs.wait` may still have started the run, while a `runs.stream` cancelled before its first read starts none. Cancelling a stream read closes the stream. `async_connect` takes the same `headers=` as `connect`; `await client.aclose()` closes the client, and `async with async_connect(url, token) as client:` closes it on exit.

## Remote tools

`as_tool(client, name=..., description=..., entry=...)` returns a callable object with `name`, `description`, `input_schema`, `annotations` and `execute`. Call `tool.execute({"input": "Hello"}, run_id="parent-run", call_id="call-1")`, or call the object directly with the same arguments. The tool starts one background run, follows its resumable stream, then reads and returns the final run output.

Options include `assistant` (an ID or `{id, version}` reference), `thread_id`, `input_schema`, `to_input`, `to_output` and `annotations`. The default input schema accepts an `input` string; a custom schema without a mapper forwards the arguments object. The internal `callId` argument is always removed before forwarding. Assistant entry discovery is lazy and cached; a failed lookup may be retried by the next call.

Stable calling-run and call IDs produce a scoped idempotency key. Missing, invalid or overly long IDs omit the key. Server idempotency can replay a cancelled or failed run, so a genuinely new attempt needs a new call ID.

Pass a `threading.Event` as `cancel_event` to stop the caller promptly. Cancellation requests run independently, including when the run ID arrives after the caller stops. Keep the process alive for that cleanup. No mutation is retried; if a start never returns an ID, inspect server state rather than assuming nothing ran.

After a lost stream, the tool performs one read bounded by the smaller of the client timeout and ten seconds. A settled run supplies its result or failure; an unreadable or active run gets one cancellation request, and the stream error includes `details.runId`. A failed, paused or waiting run raises `run_not_succeeded`; waiting runs can be answered through `interrupts.resolve`.

## Errors and limits

`RemoteAgentError` exposes `status`, `code` and `details`. Mutating requests are never automatically retried, including when dispatch or response delivery is uncertain. Use explicit idempotency keys where supported and inspect the remote state before deciding to repeat a mutation.

`connect` calls an agent that is already deployed; it does not deploy or execute an agent locally. `omega_client.deployments` creates, reads and rolls back deployments on a control plane. Both are synchronous (`omega_client.aio` wraps `connect` for asyncio), use finite positive timeouts, and read no proxy or credential settings from the environment; the deployments client reads `OMEGA_DEPLOY_REGION_ENDPOINTS`, and only to choose the endpoint for a region. Cancellation is best effort, not a guarantee that remote execution has stopped. Integrate the callable tool into the Python agent framework you use; no framework dependency is installed.

Deployment `env` keys and `secret_refs` must be environment variable names. Like the JavaScript client, Python rejects deployment-owned names, `OMEGA_BRIDGE_` names, `OMEGA_LAYOUT_H_CHILD_IDENTITY`, and `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY` in any letter case, before sending a request.

When creating a deployment with `studio=False` (the Python default), Python adds `OMEGA_SERVE_NO_STUDIO=1` to the request environment and factors it into the idempotency key, matching JavaScript's explicit `studio: false`. If JavaScript omits `studio`, it sends `serve.studio: false` without inserting that environment setting. Python cannot express that omitted JavaScript form. Upgrading from a Python release that omitted the setting changes the key for `studio=False`; a retry can create a second deployment. If you upgrade after a lost create response, check the deployment status before retrying.

The tests use a deterministic loopback protocol fixture and optionally compare it with the public JavaScript SDK. Those tests are not native-framework or hosted-deployment acceptance evidence.

## Graph facade

`RemoteGraph` is a thin, dependency-free facade over this client, not a full
framework Runnable implementation. Supply an entry for stateless calls or an
existing thread through `config["configurable"]["thread_id"]`.

```python
from contextlib import closing
from omega_client import RemoteGraph

graph = RemoteGraph(client, entry="echo").with_config({
    "configurable": {"thread_id": thread["id"]},
    "metadata": {"source": "graph-example"},
})
answer = graph.invoke({"message": "Hello"})
state = graph.get_state({})
page = graph.get_state_history({}, limit=10)
with closing(graph.stream("Hello", stream_mode="values")) as events:
    for event in events:
        print(event["event"], event["data"])
```

Constructor options are `entry`, `assistant` (an ID or `{id, version}` reference)
and `config`. `with_config(config)` returns an independent facade; defaults,
bound options and call options merge in that order. `configurable` and `metadata`
merge one level; caller dictionaries are copied. Metadata is sent with the run.
A `thread_id` of `None` selects a stateless invocation. Other config fields are
not forwarded: `checkpoint_id` is informational, not a replay or fork selector.

`invoke(input, config=None)` returns successful output, including null output.
A waiting run returns `{"__interrupt__": [{"id", "value"}, ...], "run_id": run["id"]}`, LangGraph's item: `value` is the
interrupt's payload (the `input` of its `client.interrupts` record) and `id` its `client.interrupts` id, with none of the
Omega record's other fields. A run the interrupts list has no row for gives its approvals, else a one-item list holding
its pause, in the same shape, else empty. Use `client.interrupts` to inspect and resolve
all pending interrupt kinds. Every other non-success status raises
`RemoteAgentError` with code `run_not_succeeded` and `runId`/`status` details.
`invoke`, `stream`, `ainvoke` and `astream` take LangGraph's Command, `{"resume": value}` or a `langgraph.types.Command` when langgraph is loaded (a mapping with a `resume` key is read as one), and resume the waiting run of the thread in `configurable.thread_id` with its `resume`, `update` and `goto` through `client.runs.wait` / `client.runs.stream`; no thread id, `graph` and a Command beside other input keys are refused before any request, `Command(resume=None)` carries no answer, and a mapping with `{"resume": None}` is refused (LangGraph's resume is a value), and `batch` refuses a Command input.

`get_state(config)` requires a thread and maps its newest run's checkpoint to
`values`, `next`, `config.configurable.thread_id`/`checkpoint_id`,
`metadata` (`run_id`, `status`) and empty `tasks`. A thread without a run has
null values/checkpoint/status. `get_state_history(config, limit=..., before=...)`
returns the existing protocol page unchanged: `{order, items, before}`, newest
first; each item has `runId`, `threadId` and `checkpoint`. This is not a framework
StateSnapshot iterator. Both state methods merge bound defaults with the config.

`stream(input, config=None, stream_mode="values")` yields the original
`{event, id, data}` dictionaries, including terminal events. Closing or exhausting
the generator closes its HTTP stream; close explicitly when stopping early.
`ainvoke`, `aget_state` and the `astream` async generator use `asyncio.to_thread`.
Use `contextlib.aclosing(graph.astream(...))` for early async exits. Async stream
cancellation closes the stream, including one returned by an in-flight start;
cleanup may wait for that start's finite client timeout. Cancellation of an
async invocation does not stop its worker or cancel the remote run. Stream
closure also does not request remote run cancellation; use `client.runs.cancel`.

`graph.update_state(config, values, as_node=None)` (and `aupdate_state`) writes the
thread's state with `client.threads.update_state`: one request, nothing runs, and the
next run continues from the written state. The checkpoint is the config's
`checkpoint_id` when set, else the server's newest writable one; the checkpoint at
the end of a finished run is not writable. Checkpoint history, forks and reruns are
on `client.runs`. `graph.get_graph(xray=False)` (and `aget_graph`) returns the deployed
entry's graph as a `DrawableGraph`: `nodes` (a dict of id to node with `id`, `name` and `data`), `edges` (each with
`source`, `target`, `conditional` and `data`), `draw_mermaid()` and `to_json()`, built without langchain_core. It is also the
server's `studio-graph/1` document, a dict (`graph["nodes"]`, equality with the document), and `graph.document` is a plain copy.
`get_state` fills `created_at`, `parent_config` and `metadata` from the state answer's `langgraph` view when the server sends it;
without it they are `None`, `None` and the run id and status. With `frame_view="langgraph"`, a stream of a run that ends waiting
carries its pending interrupts as `{"__interrupt__": [{"id": ..., "value": ...}]}` in the `updates` and `values` parts before `end`: one part per pause, so a bridge entry's own server part is kept (its id is rewritten to the interrupts id only when it is a LangGraph id the interrupts rows carry as `langgraph:id:<id>`) and a workflow with no such part gets the client's.
Framework-specific Runnable adapters are a separate follow-up. Tests are loopback protocol simulations, not
hosted graph or cross-language acceptance evidence.

### Batch execution and async history

`graph.batch(inputs, config=None, *, return_exceptions=False)` invokes inputs
**sequentially** and returns a list in input order. Supply one config dictionary
for all inputs or a list containing one config per input; defaults and
`with_config` still apply. A config-list length mismatch raises `invalid_request`
before any request, including with `return_exceptions=True`. Empty inputs return
`[]` without requests (a supplied config list must also be empty).

```python
answers = graph.batch(["First question", "Second question"], {"metadata": {"source": "batch"}})

# Inside an async function, using the same graph over a synchronous client:
results = await graph.abatch(["First question", "Second question"], [
    {"configurable": {"thread_id": "thread-1"}},
    {"configurable": {"thread_id": "thread-2"}},
], return_exceptions=True)
page = await graph.aget_state_history({}, limit=10, before="checkpoint-id")
```

The first refusal normally raises and leaves later inputs unstarted. With
`return_exceptions=True`, its slot contains the original `RemoteAgentError`
(status, code and details preserved), and execution continues. Waiting interrupts
are results, as with `invoke`; nothing is retried. `abatch` wraps `batch` with
`asyncio.to_thread`, not concurrent invokes. Cancelling its await does not stop the
worker, remaining inputs or remote runs.

`aget_state_history(config, *, limit=None, before=None)` likewise wraps
`get_state_history` with `asyncio.to_thread`: the same request, config merging,
validation and unchanged protocol page, not an async snapshot iterator.

## Project auth for omega serve

A Python project can write its own auth for `omega serve` with `omega_client.auth.Auth`
and name it in `omega.studio.json` as `"auth": { "path": "./auth.py:auth" }`.

```python
from omega_client.auth import Auth

auth = Auth()

@auth.authenticate
def authenticate(request):  # {"method", "pathname", "headers"}; header names are lowercase
    if request["headers"].get("authorization") == "Bearer demo-token":
        return {"id": "u1", "attributes": {"team": "blue"}}
    return None  # refused with 401

@auth.on.threads.create  # also auth.on("threads:create"), auth.on.threads, auth.on("*")
def stamp_owner(request):
    return {"allow": True, "metadata": {"owner": request["principal"]["id"]}}

@auth.on("runs")
async def runs(request):
    return request["principal"]["id"] == "u1"  # True allows; False refuses with 403
```

There is exactly one `authenticate` handler. Keys are `*`, a resource (`server`, `entries`,
`assistants`, `threads`, `runs`, `receipts`, `datasets`, `experiments`, `dev`, `docs`, `store`,
`metrics`, `crons`) or `resource:action` (`read`, `search`, `create`, `update`, `delete`, `create_run`,
`cancel`, `stream`); an unknown or repeated key raises `ValueError`. For each request the most
specific handler decides; with none, the request is allowed. A refusal is
`{"allow": False, "status": 403 or 404, "reason": "..."}`. A handler that raises or returns
anything else fails closed, like a throwing JavaScript hook, and its error never reaches the caller.

`omega serve` runs the handlers in `python -m omega_client.auth_serve`, using `OMEGA_AUTH_PYTHON`,
else the project's `.venv/bin/python`, else `python3`, with the project root as the working directory; its prints go to stderr, never to callers.
The handlers are trusted deployment code, like a JavaScript auth module: they are not isolated
and see request headers as sent, including Authorization.
