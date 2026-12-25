# Python callable bridge

This standard-library runtime preserves the explicitly selected Python callable
as the `agent` entry over `omega-bridge/1`. The deterministic `fixtures/callable`
project demonstrates the synchronous contract without a model, provider key,
Python dependency, or package install. The registry/async extension below adds
trusted adapter discovery and awaitable callables, not ordinary CLI zero-wrap
activation or evidence for a particular framework SDK.

## Invocation and packaging

The bridge package build copies this directory into
`@omega/studio-adapter-bridge/dist/omega_bridge`. Its existing `files: ["dist"]`
packaging carries the bootstrap into the installed runtime image. The launcher
resolves the bootstrap beside itself, not from a source checkout.

In the standard deployment image, `bridge.command` is an argument array with
`node`, `/srv/omega/node_modules/@omega/studio-adapter-bridge/dist/runtimes.js`, and
`module:export` as its three elements. See the sample's `omega.studio.json` for the
complete configuration. Outside that image, replace the launcher path with the
absolute installed package's `dist/runtimes.js` path. Run from the project root.
There is no new CLI flag or public npm export.

The launcher uses the project's `.venv/bin/python` (`.venv/Scripts/python.exe` on
Windows) if present, otherwise `python3`, always with `-I -B`. The supplied image
sample installs `python3` through existing `build.systemPackages`; it does not use
a new `build.python` field or dependency-stage installer. A virtual environment
and any third-party dependencies must already exist in the execution image.
Frozen lockfile installation and Python version selection are outside this slice.

For imported LangGraph Python projects, Studio can stage inline `langgraph.json`
`env` maps before launch. The registry validates them without changing the child
process environment; dotenv paths and dependency installation remain unsupported.
The registry's own `langgraph.json` discovery also accepts the minimal template's
`dependencies: ["."]`, a `python_version` of 3.11 or later and dotted
`pkg.graph:graph` selectors; neither setting installs packages or selects the
interpreter. Studio's imported-project path does not route these shapes here yet.
See [honoured settings](../../../docs/public-docs/deploy/frameworks/langgraph.md#honoured-langgraphjson-settings).

## Callable contract

The exported function takes one decoded bridge request dictionary and returns one
finite JSON output, directly or through an awaitable. The request contains `runId`, `entryId`, `threadId`,
`input`, `previous`, `history`, `resume`, `traceparent`, and `contentLane`. Unknown
fields are accepted. Requests are limited to 1 MiB; required field types and replay
turn roles are checked. Non-null `resume` is refused because interrupts are not
supported. Non-finite numbers, exceptions, and non-JSON output are refused.

The runtime declares `state: "replay"`, `streams: []`, and `interrupts: false`.
P1's existing thread store supplies `history` and records successful user/assistant
turns. The callable should use that history rather than a process-global session
dictionary. `previous` is part of the wire request but this adapter does not claim
the save tier. The sample's second response returns the first user turn from
`history`, so `Ada` must arrive through the same Studio thread.

Success is one SSE `final` frame with `output`; execution failure is one SSE
`error` frame with a bounded generic message. Import failures are described on the
entry as `loadError` and cannot execute. Bridge health means the authenticated
transport is ready to describe entries, including failed imports; it is not an
entry-readiness claim. Studio's entry list and front `/health` are the served
readiness checks.

## Process boundary and limits

Only the child Python interpreter imports project code. Its bootstrap imports the
standard library before adding the explicit project root to `sys.path`. The Node
launcher removes every `PYTHON*` and `FI_*` variable, even if named in `bridge.env`,
and every `OMEGA_*` variable except the four bridge controls. The bootstrap consumes
those controls and removes them before project import, retaining only
`OMEGA_BRIDGE_DATA`. Parent environment allowlisting remains unchanged.

On platforms that set a proxy, the child uses the platform's proxy and project proxy
settings are replaced. When the host configuration holds any of `HTTPS_PROXY`,
`HTTP_PROXY`, `NO_PROXY` or `ALL_PROXY` (either case), the child receives the host's
`HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` values and every proxy name the project
declared is dropped, in any case form. The host's `ALL_PROXY` is not passed, because the
platform's gateway serves HTTP CONNECT only. The host values come from the worker's boot
snapshot or the server's frozen configuration, so project environment cannot change
them. A value over 4096 bytes, or with a NUL or a line break, refuses the start. Where
`OMEGA_BRIDGE_PLATFORM_PROVISIONED` is `1`, a proxy URL with a user name or password
refuses the start too. Both refusals use fixed messages that echo no part of the value.
When two case forms of one proxy name both carry a value and differ, the start is refused with a fixed message. A project
cannot set a proxy name, an `OMEGA_BRIDGE_*` name or `OMEGA_LAYOUT_H_CHILD_IDENTITY` as a setting, a secret or an image `ENV`
line, and the platform's proxy values are replaced in tenant output. The platform's `NO_PROXY` should include
`127.0.0.1,localhost` so the trace relay stays local. When the host sets no proxy name, the project's declared proxy names pass as before.

The server binds only `127.0.0.1` on the parent's assigned port and requires the
per-start bearer token on every parsed request. It does not log requests or tokens.
Before recovery or project imports, the child holds an exclusive OS lock on
the `OMEGA_BRIDGE_DATA` directory itself for its lifetime (on Windows, on an
`.owner.lock` file inside it, which must never be unlinked while any owner runs).
A second child using the same directory exits with `bridge_data_already_owned`;
the lock releases on process exit. This requires a
filesystem with working OS locks and does not supply multi-host coordination.
The data directory is honored but there is no new state store.
Project code is still arbitrary child-process code, not a separate sandbox; it
can write its own output, start children, or perform side effects.

Cancellation is cooperative, and thread forget is limited to the child-owned
namespace and an optional trusted adapter hook, as specified below. Closing an HTTP
stream alone does not guarantee that an executing callable stops. There are no
claims about forced shutdown, orphan cleanup, durable resumable execution, provider
cancellation, tracing, actual external SDK behavior, or Node callable support.
Async callable and adapter streaming behavior are specified below; generator
closure alone is not provider cancellation or a durable native-state certificate.

## Focused verification

After building the workspace on a cloud machine with Docker, run the existing
package tests including `src/python-runtime.test.ts`, and run
`node packages/studio-adapter-bridge/conformance/python-callable-c1-c2.mjs` from the
repository root. The runner deploys the sample using `omega deploy --local-docker`,
uses the in-repository `connect()` client, checks every served entry is ready plus
front `/health` is 200, and performs two successful turns on one Studio thread.
It also hashes the sample before and after deployment, excluding only `.omega`.
It introduces no privileged container, host namespace, capability, or socket mount.

The acceptance report covers C1 and C2 only. C3–C8 are explicitly not run and are
not implied by unit checks. Source and tests alone are not runtime-pass evidence;
only a completed cloud run can establish these checks for a particular revision.

## Registry and async extension

Omitting the positional `module:export` argument selects discovery. The launcher
and isolated `-I -B` interpreter are unchanged. The runtime loads its own registry
and trusted `omega_bridge/adapters/*.py` metadata before inserting the canonical
project root. Private/helper adapter modules are skipped. No project plugins,
entry points, remote registry, runtime pip installer, or SDK-specific type branch
is part of this registry. Optional dependencies remain project-pinned image inputs.

A trusted adapter exports `ADAPTER_ID: str`, `IMPORT_ROOTS: tuple[str, ...]`,
`find(module) -> tuple[Found, ...]`, and
`async def run(agent, input, thread_state)` as an **async generator**, not a
coroutine returning one. `omega_bridge.registry.Found` is a NamedTuple with
exactly `agent` then `entry`. The adapter's find function must check actual native
types without inference or client setup, deduplicate aliases by object identity,
and choose the lexicographically first public export. Entries use that module's
stable dotted name plus the public export, without truncation, and carry `label`,
`framework`, `state`, `streams`, `interrupts`, `requiredEnv` (names only), and
optional object-valued `inputSchema`/`graph`.

AST discovery visits regular Python files in sorted relative-path order. It skips
symlinks, dot directories, `venv`, `env`, `node_modules`, `__pycache__`, `build`,
`dist`, `tests`, `test_*.py`, `*_test.py`, and `conftest.py`. Module paths must be
identifiers; package `__init__.py` maps to its package, while root `__init__.py`
is skipped. Only absolute imports whose first component matches an adapter root
select a module; relative and dynamic imports do not. Matching find functions run
in adapter-ID order. Normal parent-package and transitive imports can execute:
this is **not an import sandbox**. A file that does not import, parse or give its
agents is an entry of its own with a `loadError`, and the others stay: the kind
of the error, the first line of its text without keys and without values of the
environment, the file and the line, and one step (`_load_errors.py`). A key that
the file asked for while it was loading stands in that entry's `requiredEnv`.
Invalid metadata, duplicate IDs and more than 64 entries fail the entire catalog
with a neutral, non-runnable `discovery-error` entry. An empty catalog is valid
but does not provide a ready agent.

Adapter events use `kind` as the SSE event name, with the remaining fields as the
JSON payload: `message(text)`, `update(node, data)`, `custom(name, data)`,
`interrupt(value)`, `final(output, save?)`, or `error(message, code)`. Frames must
contain finite JSON with string object keys. Each is flushed as produced; message
frames are suppressed when `contentLane` is false. Adapters must not move private
message text into update/custom events; this is not comprehensive redaction
certification. The first final/interrupt/error terminates consumption, and the
runtime closes the generator in finally. Invalid events, missing terminals, and
uncaught execution exceptions produce only a generic adapter error. Explicit
callables still receive the **complete** request, including extension fields;
a returned dictionary containing `kind` is ordinary output, and callable
generators are not interpreted as adapter streams.

Every adapter run receives a fresh read-only-by-contract state dictionary with
`runId`, `entryId`, `threadId`, `previous`, `history`, `resume`, `traceparent`,
`contentLane`, and `dataDir`. Input is separate; resume never replaces it.
Non-null resume is refused for entries with `interrupts: false`. P1 alone commits
history/save on successful final: omitted save preserves, explicit null clears,
and interrupts/errors commit neither. Native continuation must be implemented
and independently proved by the adapter; passing history is not native restore.
Mutating the supplied dictionary does not commit state.

Let R be the canonical data root captured before project import and H be lowercase
SHA256 over UTF-8. The private namespace is
`R/adapters/H(entryId)/threads/H(threadId)`, or
`R/adapters/H(entryId)/runs/H(runId)` without a thread. Directories are created
with restrictive permissions; symlink components beneath R and escaping resolved
paths are refused. Raw IDs, tokens, credentials, and P1 store objects are not
exposed as filesystem paths or state handles. This namespace is not an external
writer lock, sandbox, native durability, redeploy, cancellation, or cleanup
promise. Async execution uses a new per-request scope, so adapters own SDK
connect/disconnect and may not assume cross-run event-loop affinity.

The focused `src/python-registry.test.ts` suite installs the explicitly labelled
`fixtures/synthetic-registry` adapter only into an isolated test copy. It is
synthetic protocol evidence, not real SDK validation. The separate cloud-only
`conformance/python-async-callable-c1-c2.mjs` deploys `fixtures/async-callable`
through the installed bridge and in-repository `connect()` client, checks served
readiness, two same-thread turns, unchanged sample hashes, and teardown. It covers
C1–C2 only; C3–C8 and ordinary no-manifest CLI activation remain outside this
slice. No runtime pass is claimed until the exact source is exercised in cloud.

## LangGraph root topology

Discovery reads the compiled graph's already-built `builder` data and advertises
optional `graph: {schema: "langgraph-root/1", nodes, edges}`. It does not call
`get_graph`, execute SDK writers or routes, or import drawing/encoding modules.
Plain edges, declared conditional/Command destinations, and waiting-edge joins
are projected with the pinned SDK's root node/edge ordering and inferred termini.
Loops, joins reached at several depths, staggered barriers and nodes nothing reaches
are drawn as `get_graph()` draws them: the adapter reproduces the SDK's step loop
on the static data (a branch's or Command's declared destinations fire the first time
that node runs, a join fires when all its sources have written), so the SDK's inferred
END edge is the same.
Nodes contain only `id` and `label`; edges contain only `source`, `target`,
`conditional`, and a string-or-null `label`. No runnable, metadata, config or
routing code is serialized. Node IDs must be printable, nonblank and at most
120 UTF-16 units; display labels are cleaned and capped at the same length.
The entire optional topology is omitted for undeclared branch destinations,
unsupported data, a chain deeper than the SDK's own
250-step drawing limit, or more than 256 nodes / 1024 edges; the entry remains
executable. No partial or guessed topology is advertised.

The bridge sanitizes this graph into inert workflow metadata for Studio's graph
endpoint. Root start/end nodes and conditional routing labels are displayed;
conditions remain null because routing is code. Execution still uses the single
`agent` bridge envelope. Live run overlays are not part of this contract.

A root node that is a compiled subgraph (the compiled node's own `subgraphs`, as
`Pregel.get_subgraphs` reads them) adds optional `groups: [{id, nodes, edges,
groups?}]` beside the root graph. A group is that subgraph's own root graph,
drawn by the same rules, with every id qualified `parent:child` as LangGraph's
xray drawing does (langchain_core `Graph.extend` prefix), for example
`{"id": "last", "nodes": [{"id": "last:__start__", ...}, {"id": "last:inner",
...}], "groups": [{"id": "last:inner", ...}]}`. The root nodes and edges are
unchanged, and a graph without subgraphs has no `groups` key. An undrawable
subgraph gets no group; groups deeper than 8 levels are left out; when the whole
picture would exceed 256 nodes / 1024 edges, only the root graph is sent. A group
may also carry `schemas: {input, output, state, config, context}`: that
subgraph's own JSON schemas as LangGraph renders them for an assistant's
subgraphs (state is one optional field per channel; a schema that cannot be
rendered, or is over 1 MiB, is left out). Studio drops a member that is not a JSON
object and keeps the picture's schemas within 4 MiB in all. The
bridge refuses the whole topology for malformed groups. The cloud-only `test_langgraph_topology.py` uses the existing bound
child harness and an independent pinned-SDK oracle; Studio has separate graph
projection/endpoint tests. Neither source alone is a measured end-to-end pass.

## LangGraph continuation, Store and streams

A single pending dynamic interrupt can resume at the root or in a declared
subgraph node, including after child-process restart. The adapter validates the
persisted task namespace and interrupt ID recursively through declared subgraphs.
Runtime-created subgraph pauses are supported like declared ones (answers, commands,
state edits, simultaneous pauses, replay, copy and history), proven from persisted
checkpoints; a record the proof contradicts is refused, bound to the checkpoint, and
the refusal survives retries. Streams are not refused: a graph built inside a node call publishes its message, update and (with
`nativeStreams`) native frames with its SDK namespace, like a declared subgraph. LangGraph entries describe
`pauseMarker: "marked-pause-v1"`; with `pauseMarker: true`
on a run or replay request, interrupt frames add `pause`: `"interrupt"` or
`"interrupts"` (then `value` always lists `{"id","value"}` entries) or
`"breakpoint"` (`value` `{"breakpoint","node"}`), set from what the adapter observed;
`registry.validate_frame` checks a marked frame matches its marker. They also describe
`commandInput: "send-pairs-v1"`: a resume's `__omega_command__` takes goto targets
`{"node","input"}` (native `Send`) and update `[key, value]` pairs (native tuples). LangGraph entries also describe
`taskStatus: "task-status-v1"`; with `taskStatus: true` on a run or replay request the adapter adds `task` frames
(`ns`, `phase` start|result, `id`, `name`, `step`, and `index` on a start; `status`, `wrote`, optional `cached` and,
on the content lane only, `error` on a result) from the SDK's `tasks` stream, for the root and the drawn
subgraph groups only, never a task's input or result. 
Root checkpoint identity
frames remain root-only; subgraph updates use bounded, distinct namespaced IDs.

Ordinary non-null JSON resume values remain opaque answers. A dynamic resume may
instead reserve the whole object as `{"__omega_command__":{"resume":"approved",
"update":{"approved":true},"goto":"next_node"}}`. At least one of `resume`,
`update` or `goto` is required; omitted fields stay omitted. A supplied `resume`
must be non-null, updates must name declared state channels, and goto accepts a
compiled node name or list of names. The entire envelope is validated before one
native SDK Command applies it. Goto adds work; it does not cancel pending tasks
or static edges. Parent-graph commands are unsupported. Invalid commands return
`invalid_resume_command`; a resume without a pending pause returns
`unsupported_resume`. Root static breakpoints publish `{breakpoint, node}` and
use non-null resume only as a continuation signal: the SDK receives `None`, not
an update/goto command or reinjected input.

Unconfigured graphs receive one durable SQLite project Store (`<data root>/store/store.sqlite3`)
shared by every entry's threads and runs, separate from each thread's checkpoints, as an Agent
Server deployment has one store. At child start, per-entry `adapters/<hash>/store.sqlite3` files
from older children are merged once, copy-only (newest `updated_at` wins a collision; legacy files
are never modified). A graph compiled with its own Store (`compile(store=...)`) is served
from the project Store instead, as LangGraph Platform replaces it with the deployment store:
the child prints one stderr line naming the store's type, and the user's store object is never
read, written or closed. The owned Store always hides expired rows and sweeps them (at most
1000 per open), so a per-item `ttl` works without `store.ttl`; a put without `ttl` never
expires unless `store.ttl` sets `default_ttl`. Thread forget does not erase
the project Store. Root `langgraph.json` may configure the owned Python
Store with `store.index`: an embedder (a local `./module.py:embed` function or a
`provider:model` string such as `openai:<embedding-model>`), positive `dims`,
and optional `fields` (default whole document). Native `search(query=...)` and
`asearch(query=...)` then return similarity-ranked results. Embedding selectors
must stay inside the project without traversal or symbolic links. Discovery imports
the selected module; the Store calls the embedder when indexing or searching.
Selected imports must resolve to the declared local sources through Python's
filesystem finder. A conflicting cache entry, lazy module or custom loader for
a selected name is refused. This checks import identity, not the safety of project
code. No index leaves existing Store behavior unchanged.

Authenticated `POST /omega-bridge/v1/store/search` inspects that same bridge-owned
Store without invoking a graph or changing items. `BridgeClient.searchStore`
accepts `{ entryId, namespacePrefix: ["prefs"], filter: { favorite: "blue" },
limit: 20, offset: 0 }`. The native Store applies filtering and pagination; the
reply is `{ entryId, items: [{ namespace: ["prefs", "user-a"], key: "favorite",
value: { favorite: "blue" } }] }` in native search order. An empty prefix searches
only the selected entry; other entries' identically named namespaces stay private.
Prefixes have at most 16 nonempty printable components of 128 characters each;
both client and child reject dots inside components because SQLite joins them
with dots. Filters are optional finite JSON objects, at most 64 KiB compact UTF-8;
client validation charges bytes while traversing, including repeated shared
subobjects, before serialization. The child validates native field paths and the
pinned SQLite Store operators (`$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`) before
any database access, returning 400 for invalid syntax even on unused stores.
Limit is 1–100, offset 0–10000, and request/reply size is at most
1 MiB. Invalid requests return 400; oversized replies 413; internal failures return
sanitized 500 errors. Searches have a five-second server-side deadline (below the
client's default 30 seconds); expiry returns 504 `store_search_timeout` after the
read transaction and connection close. SQLite progress checks interrupt expensive
preflight/filter/sort work, not just the coroutine waiting for it.
Before native search can fetch/decode a value (or parse it
in a JSON filter), a filter-free SQLite length check bounds each row's combined
stored namespace, key and value bytes to 1 MiB across the requested namespace
prefix. This conservative bound returns 413 even when an oversized row would be
excluded by the filter or offset; it does not load that row into Python. This
preflight relies on SQLite Store 3.1.3's native BLOB value encoding; non-native
TEXT-encoded values are also conservatively refused with 413 rather than loaded.
Stored keys and namespace labels are expected to be small: this preflight bounds
VALUES before decoding, but SQLite reads very large TEXT keys or namespace labels
created by graph code while computing their byte lengths. It does not provide a
metadata-only size check for those keys/labels.
Escaping and cumulative response size are checked separately during encoding.
Inspection opens an existing database read-only and never calls Store setup or
runs migrations. Missing or incomplete Store schema returns no items, as does an
unused store, without creating directories/databases. Database lock contention
returns a prompt 504 instead of waiting in SQLite's busy handler. A graph's own
Store is replaced by the project Store, so its entries search that one Store. Old children return unsupported via 404/405. Each response executes
one native search with the requested limit/offset, using the SDK's query builder
and row decoder on one Store connection and read transaction. Rows are fetched
and encoded incrementally; the first item exceeding the cumulative wire budget
returns 413 without fetching/decoding the remaining page. Concurrent writes cannot
shift items between these fetches. Separate HTTP requests do not share a historical
snapshot. Studio's memory endpoint, writes, semantic query/indexing
and TTL administration are not part of this slice; the new child/client tests
still require cloud execution.

Two more authenticated read-only routes use the same Store, scope, read-only
connection, single snapshot, five-second deadline and 1 MiB bounds. `POST
/omega-bridge/v1/store/namespaces` (`BridgeClient.listStoreNamespaces`) takes
`{ entryId, prefix?, suffix?, maxDepth?, limit, offset }` and replies `{ entryId,
namespaces: [["prefs", "user-a"]] }` from the SDK's own `list_namespaces` query, so
`*` components, `maxDepth` (1–16) truncation and order match the native SDK. A
length-only check first refuses (413) an entry Store holding any namespace longer
than 1 MiB, before a label reaches Python or the SDK's matcher, and the client
rejects listed namespaces that the request's prefix, suffix or `maxDepth` excludes.
`POST /omega-bridge/v1/store/item` (`BridgeClient.getStoreItem`) takes `{ entryId,
namespace, key }` (1–16 components, key at most 1024 characters, empty allowed) and
replies `{ entryId, item: { namespace, key, value } }`, or 404
`store_item_not_found`, which the client reports as `not-found`; the item's raw
size is checked before its value is fetched. Neither read refreshes TTL. Without
`store.ttl` both return the same rows as the native SDK. With `store.ttl`, both
apply the same expiry filter as the TTL-aware search and get: an expired but
unswept row is absent from the listing, the item answers 404, and neither size
check counts it, so it cannot cause a 413. A key containing a lone surrogate is
refused with 400. Invalid requests return 400 `store_read_invalid_request`, oversized replies
413 `store_read_too_large`, deadline expiry 504 `store_read_timeout`.

Direct bridge run requests may select `durability: "sync" | "async" | "exit"`
(default `sync`) and `streamModes: ["debug", "tasks", "events"]` (any subset,
default empty). Debug/tasks are update frames with `graph_debug` or `graph_task`
and the SDK payload. Events use one native `astream_events(version="v2")`
execution and custom frames named `langgraph.events`; with `contentLane: true`,
`data` contains `event`, `name`, `run_id`, `parent_ids`, `tags`, and native `data`. The whole encoded frame
is capped at 8 MiB minus 1024 bytes: oversize data becomes null with
`dataTruncated: true`; an oversized identity is an error. Event data that cannot
be converted or strictly encoded in the frame becomes null with
`dataUnavailable: true`. `contentLane: false` replaces all native event data with
null and `dataRedacted: true`, including chain/tool data, and omits the
graph-chosen `name` and `tags` labels (only `event`, `run_id`, `parent_ids` stay);
it does not redact existing custom/diagnostic/final lanes. This bounds wire size,
not peak serialization memory. Async/exit checkpoint identities are published only after the
stream settles and the named checkpoint is found persisted. These per-run fields
are separate from context/configurable; they are not Studio metadata forwarding
or replay-mode claims. Custom streams and root final-state selection are retained.
Cloud proof on the composed bytes is required for all these contracts.

### Explicit native state-edit capability

Describe adds `stateEdit: "native-update-only-v1"` only for a native LangGraph
entry using this adapter's owned SQLite saver and supported replay backend.
Explicit callables, other frameworks, caller-owned savers and replay-only peers
do not declare it. Entry metadata cannot self-advertise this capability; the
bootstrap derives it alongside `checkpointReplay` and `threadCopy`.

The update-only resume envelope is
`{"__omega_command__":{"update":{"count":7},"checkpoint_id":"sdk-id","as_node":"native_node"}}`.
`as_node` is optional, but Studio always supplies a mapped root `checkpoint_id`:
without a selector, an update at a dynamic interrupt could instead be a native
Command that runs nodes. Native validation/refusal precedes writes. Successful
edits emit `checkpoint {checkpointId,next}` and `final {output}` (the edited
values), with no node/update frame. A committed edit can survive a missing frame
or final persistence failure; Studio must reconcile native root history before
an implicit edit and must never replay an interrupted state mutation as Continue.
The Studio read-only recovery/refusal contract is documented in its README;
scripted transport tests are not real-SDK or deployed proof.

## LangGraph node caching

Root nodes with `CachePolicy` use an adapter-owned `SqliteCache` when the exported
compiled graph has no backend. The adapter attaches it to a copy, without
recompiling nodes or mutating the export. Graphs without root policies stay
unchanged; child graphs must configure their own backends. An application-provided
cache is preserved, remains application-owned and keeps its own sharing policy.

The owned cache is stored in the entry's data directory and shared across threads,
threadless runs and replay requests of that entry, never across entry IDs, even
when entries alias the same export. This is native compiled-graph parity: keys
follow node input and the node's `CachePolicy.key_func`, not checkpoint/thread
identity. TTL follows the SDK policy, and cache data survives a child restart when
the same entry directory is retained.

The pinned SDK passes only node input to `key_func`, not a second `config`
argument. If a node depends on thread, configurable settings, context, tenant or
approval state, include every dependency in the input used by its
`CachePolicy.key_func`, or leave the node uncached. A new thread is not a cache
partition. Keep `interrupt()` nodes uncached when each invocation must request
approval rather than reuse a previous decision.

For example, an uncached predecessor taking `config` can return
`{"cache_config": {"offset": config["configurable"]["offset"]}}`. Include
`cache_config` in the cached node's input schema and, with `import json`, use
`CachePolicy(key_func=lambda state: json.dumps([state["value"], state["cache_config"]], sort_keys=True))`.
Capture other relevant dependencies before that node runs as well. A cache hit
reuses writes without running the node's side effects or custom-writer calls,
including during checkpoint replay. Cache memoization is not an exactly-once
side-effect guarantee for concurrent runs.

## LangGraph context presets

Compiled LangGraph entries with a `context_schema` advertise the SDK's complete
`get_context_jsonschema()` document as optional `contextSchema`. Studio projects
it into existing preset declarations and uses the existing version store: active,
default and explicitly pinned versions resolve before queue admission; activating
an older version changes future runs, not accepted snapshots. Version updates
replace the whole configuration. A request's `metadata.context` replaces preset
context as a whole, for example `{"context":{"label":"A"}}`; the graph must
declare the corresponding context fields.

Only object-valued context is forwarded, separately as `astream(..., context=...)`.
Studio reuses its existing JSON Schema subset validator, retaining local `$defs`;
it does not promise arbitrary JSON Schema or Pydantic validation equivalence.
The child checks request shape before state creation and uses strict Pydantic
`TypeAdapter.validate_json` before node execution. It forwards the original JSON,
not the validator's filtered result; native SDK BaseModel/dataclass coercion still
applies. Omitted context remains omitted; null is invalid; an explicit empty
object is valid only when the declared schema accepts it.

LangGraph runs also accept `metadata.configurable`, forwarded separately as the
bridge request's optional `configurable` object and then `config["configurable"]`
in graph nodes. For example, `{"configurable":{"user_id":"example-user","model":"small"}}`
selects only application-defined values; the graph must read them itself. No
context schema is required. Native agent model/tool/instruction overrides remain
unsupported. Values must be finite JSON with string object keys, at most 64 KiB
when encoded as compact UTF-8 JSON. The size check preserves the client's number
spellings instead of reformatting them in Python. String values and object keys
must not contain unpaired UTF-16 surrogates. Top-level `thread_id`, `checkpoint_id`,
`checkpoint_ns`, `checkpoint_map`, and every `__`-prefixed key are refused with
HTTP 400 by the Python child. Studio validates object/size/reserved keys before
transport with 422. Other discovered frameworks do not accept this extension.

### Authenticated user (`serverAuthUser`)

A run, replay or state-edit continuation request for a LangGraph entry may carry the server-only field
`serverAuthUser: { identity, permissions, display?: { name?, email? } }`. The bridge reads it only when the host sends
it: the serve host builds it from the authenticated principal (gateway S6), local Studio sends none, and a run with no
request carries no identity. There is no flag to turn it on: when it is present the graph's nodes see LangGraph Platform's three keys for that invocation, `config["configurable"]["langgraph_auth_user"]`
(a dict with `identity`, `permissions`, and the attributes `.identity`, `.permissions`, `.display_name`,
`.is_authenticated`, so `Runtime.server_info.user` is set), `langgraph_auth_user_id` and `langgraph_auth_permissions`.
When it is absent a run is unchanged: none of the three keys exist. Clients cannot set the keys: `configurable` and
`input` never map to them, and `configurable` keys starting `langgraph_auth_` are still refused with HTTP 400.

The child bounds the field: `identity` is 1 to 256 characters, at most 64 permissions of 1 to 128 characters with no
whitespace, and no control (Cc) or format (Cf) character in any string. An identity or permission that does not fit
drops the whole identity (the run goes on with no keys; only the key name is logged); unknown keys, extra credential
fields such as `token` or `password`, and a display name or email over 256 characters are dropped. The identity is
re-derived from each request: a resume without the field sees no keys, and one with another identity sees only that one.
It is never stored: the checkpoint saver is handed a config with every `langgraph_auth_` key removed (LangGraph's
`get_checkpoint_metadata` would otherwise copy `langgraph_auth_user_id` into checkpoint metadata), and no bridge
file, thread state or frame carries it. Other frameworks ignore the field.

`BridgeClient.replay` accepts optional `configurable` and `context` fields with the
same validation as ordinary runs. Its caller supplies per-replay settings; Studio
checkpoint replay carries the parent's validated runtime context into native
`astream(..., context=...)`. Optional `checkpointIdentity: true` requests a
`checkpoint` frame with the SDK's `checkpointId` and `next` nodes for each persisted
root checkpoint on the replayed branch; omitted identity requests emit no checkpoint
frames. A replay also takes the per-run options of an ordinary run, with the same
values and rules (a bad value is 400 `checkpoint_replay_invalid_request`; a node the
graph lacks is the `invalid_breakpoint` error frame): `durability` (`exit`, `async` or
`sync`, the default, which is what a replay always used), `streamModes` (`debug`,
`tasks`, `events`), `interruptBefore` / `interruptAfter` (a replay then pauses at the
node as a run does, with a resumable pause, marked when `pauseMarker` is sent) and
`nativeStreams: true` (LangGraph's own parts as `native` frames beside the checkpoint
and step frames). Omitting them leaves a replay as it was. The agent-server's
`.../replay` route is not changed here. The native checkpoint, not the original input, seeds
execution. Neither context nor configurable chooses the saver, data directory,
stream mode or durability. The host thread (or run ID
for a stateless call) and Omega's replay checkpoint remain authoritative. Nested
business fields named `thread_id` are only data. Omitted settings stay omitted;
they are not a Studio preset or persisted bridge-thread setting. Explicit callables
keep the complete extension request contract. Real-SDK and Studio/store seams
require cloud verification; neither alone proves a deployed end-to-end invocation.

## Cooperative cancellation and scoped forget (additive r2)

A child-local lock reserves validated run IDs before HTTP 200, state creation or
user invocation. Duplicate active IDs return 409 `run_active`. Cancel accepts
intent with 202 `{"status":"requested"}` for reserved/running/closing runs;
unknown or retired IDs return 404 `run_not_active`, and a normal terminal already
selected returns 409 `run_finishing`. There is no completed-ID ledger: do not reuse
logical run IDs. A pre-start request is latched. An owner-loop callback rechecks
identity and phase and injects cancellation at most once, so duplicate requests
cannot repeatedly cancel cleanup.

The runtime stages final/interrupt/error/cancelled, finishes generator cleanup,
then emits one terminal. Cleanup failure becomes a sanitized error. Accepted
intent suppresses later successful output; a normal terminal selected first wins
late cancellation. `event: cancelled` carries `{}` and no output/save. This event
is runtime-owned, not an additional adapter-yield form. Node maps it to its
existing failed-with-cancelled-reason outcome without committing P1 history/save.
Actual Studio caller cancellation status must be observed separately. Old peers
that never send the event remain compatible; old readers may ignore it and report
missing terminal, never a fake successful final.

A 202 is **not cleanup success or preemption**. Blocking synchronous code may
continue until it returns, and code suppressing cancellation may never stop.
There is no provider/descendant-process kill guarantee or universal completion
deadline. The reservation lasts through cleanup and terminal emission.

### Double-texting on a running Python thread

Python run requests accept optional `multitaskStrategy: "reject" | "interrupt"`;
bridge callers set it as run `metadata.multitaskStrategy`, for example
`{"metadata":{"multitaskStrategy":"interrupt"}}`. Omission defaults to `reject`:
a second active run on the same entry and non-null thread returns HTTP 409
`thread_busy` before invocation, without cancelling the first. Unsupported
strategies return 400 at the child (422 at the TypeScript metadata boundary).
Threadless runs, different threads, and different entries sharing a thread ID
remain concurrent. Active owners, copy, history, replay and scoped forget reserve
`(entryId, threadId)`, matching native state directories; there is no second lock
or distributed queue.

`interrupt` reserves the successor, requests the existing cooperative cancel,
and starts only after the predecessor emits cancelled and its adapter/event loop
have closed. The old run's SDK checkpoints are not deleted or rolled back; a new
LangGraph input starts from the saved state. This is not `Command(resume=...)` for
a human interrupt. A cancelled graph can separately replay its persisted root
checkpoint to finish pending nodes without rerunning completed nodes. While a
replacement waits, further same-thread runs, copy, replay, history and forget are
busy. A normally finishing run is also busy rather than retroactively cancelled.

If cancellation does not settle within 30 seconds, the successor is refused with
409 `thread_busy`; the predecessor remains reserved until it really stops. Failed
cancellation/cleanup returns 409 `thread_interrupt_failed`, never starts a
successor, and does not erase state. Cancel is cooperative, not forced preemption.
`enqueue`, `rollback`, provider cancellation and deployed
Studio status/queue behavior are not covered by this child-local contract.
Cross-process admission exists only under Postgres and is covered by
`test_persistence_backend_admission.py`.

Adapters may additionally export
`async def forget(agent, thread_id, data_dir) -> None`. Absence is valid; a present
hook must be a coroutine function and return exactly None. Hooks are trusted,
thread-scoped and idempotent, including when no local directory exists. DELETE
`/omega-bridge/v1/threads/{encodedThreadId}` with JSON `{"entryId":"chosen"}`
reserves only that entry/thread: validate scope, await hook, check None, revalidate,
then default-remove only that entry's thread directory. Studio startup retries
always send the deleted entry ID; another alias's native history survives restart
and remains resumable even when it uses the same session ID. Invalid/unknown
entry bodies return 400 `invalid_forget_request` without removing state.
Bodyless requests retain the legacy catalog-wide behavior, reserving each
entry/thread and visiting entries in sorted ID order; single-entry peers are
unchanged. Explicit callables have no hook. Forget does not create directories.
Active or closing runs, another forget, and new runs in a reserved entry/thread
are refused with 409 `thread_busy`. Successful/missing state returns 200
`forgotten`; unsafe paths return 409 `unsafe_thread_path`, hook/removal failures
500 `thread_forget_failed`, and selected failed entries 503 `adapter_unavailable`.
Failures never use 404/405, which the existing client treats as successful absence.
The client's `forgetOutcome`, used by Studio thread deletion and TTL cleanup, accepts
only the completed 200 `{"status":"forgotten"}` acknowledgement: pending, malformed,
404 and 405 responses or a lost reply are ambiguous and keep the deletion intent;
409 `thread_busy` is a definite refusal. `forget` keeps the legacy boolean in which
404/405 mean absence for startup retries against older peers.

Removal uses no-follow parent descriptors and symlink-resistant `shutil.rmtree`
with `dir_fd` (normally Python 3.11+ on supported Unix platforms); unavailable
primitives fail closed. Entry parents, other threads and run-scoped folders remain.
Across-entry partial completion is possible, so retries must be idempotent. This
is not malicious-hook containment or exclusion of external filesystem writers.

Entries may declare optional `optionalEnv` **names only**, with missing-field
empty-list semantics. Python and Node reject invalid names and case-insensitive
FI_, OMEGA_ or PYTHON prefixes; provided lists are preserved, not made required.
No values are copied or forwarded here. Authorized loader selection, masking and
restart belong to the separate consumer implementation.

Reservations are child-local; the data-owner lock refuses a second Python child
rather than attempting distributed admission. Studio persists an entry/thread
pending-deletion intent before dispatch and checks quarantine under thread
admission before starting, queueing, resuming or claiming Continue. A fresh intent
is cleared only on definite busy/non-dispatch refusal. Unknown outcomes and later
publication/storage failures keep it through restart reconciliation until Studio
deletion commits. Successful deletion retires the intent, not the permanent
publication fence. These filesystem markers rely on atomic operations, not
power-loss durability or exclusion of arbitrary external writers.

Cloud-only `src/python-controls.test.ts` uses the real runtime and BridgeClient
with a labelled synthetic adapter, deterministic barriers and old-peer controls.
`conformance/python-controls-c4-f1.mjs --mode sync|async` prepares actual local
Docker C4/CANCEL and F1/THREAD_FORGET evidence: observed Studio cancellation plus
finally, and Studio deletion followed by default scoped cleanup at child restart.
The sync sample is intentionally bounded, not preemptible. Existing C1/C2 runners
remain unchanged. F1 does not rename historical C8 (failed-revision rollback), and
neither synthetic hooks nor explicit samples certify a native SDK capability.
All new source and proof preparation remain pending executed cloud results.

### Native Pydantic AI OTLP tracing

For the discovered native `pydantic-ai` adapter (not an explicit callable or a
custom bridge server), name `OTEL_EXPORTER_OTLP_ENDPOINT` in `bridge.env` and set
its value in the worker environment. This is the standard OTLP/HTTP base endpoint;
the exporter appends `/v1/traces`. If needed, also name
`OTEL_EXPORTER_OTLP_HEADERS` explicitly and use the standard OTel header format.
Do not put credential values in the manifest, command arguments, or source.
`FI_*` values do not reach the child. With both Future AGI keys on the worker, the
parent's trace relay supplies the loopback endpoint and header itself and adds the
platform authentication, so no OTEL names are needed in `bridge.env`.
The relay path to Pydantic AI auto-instrumentation is tested in a sandbox with a stand-in collector; delivery to a live collector is not verified.

Declare `traceai-pydantic-ai==0.2.0` in your project's requirements, lockfile or
`pyproject.toml`. The unchanged Python dependency image stage installs exactly
that selected metadata; it does not inject tracing packages or replace the
project's Pydantic SDK. In hash mode, include the complete resolved dependency
pins and hashes in your own lockfile. For a separately managed interpreter,
install the declared dependency at image build, never per request. The provided
`omega_bridge/requirements-tracing.txt` is an optional input for non-hash-mode
provisioning; it is not a complete hash-locked dependency set.
Both full `pydantic-ai` and `pydantic-ai-slim` metadata are supported: for slim,
the bridge validates the real SDK against every instrumentor-declared constraint
before using the instrumentor's public dependency-check override.

No endpoint (including blank) means no bridge instrumentation or optional tracing
imports. To opt out, set
`OTEL_PYTHON_PYDANTIC_AI_INSTRUMENTATION_ENABLED=false` and explicitly include
that name in `bridge.env`. If an endpoint is set but `traceai-pydantic-ai` is
missing, discovery logs one value-free startup line asking you to add it to your
requirements; native agent execution remains available without tracing. Other
incompatible or incomplete tracing dependencies produce a fixed configuration
error, never the endpoint or raw exception. No package is installed at runtime.

Bridge-owned tracing uses a private standard OpenTelemetry provider, one HTTP
exporter and batch processor, and resource service name
`omega-bridge-pydantic-ai`. It does not replace the app's global provider or
propagators. Incoming W3C `traceparent` is attached only around the native run and
detached before yielding; missing/invalid parents start independent traces.
Batch export uses a two-second exporter timeout and a two-second drain outside
the event loop. Collector availability/delivery is not guaranteed by agent
success. Privacy is metadata-only even when `contentLane=true`: prompt, output,
model/tool content, invocation parameters and derived error details are hidden.

Already instrumented applications retain ownership: the bridge does not replace
their instrumentor/provider, add an exporter, flush their provider, or change
their privacy policy. They must configure their own export and content policy;
this path is not a claim of bridge-owned metadata-only export. The opt-out stops
bridge initialization/context handling, not application-owned instrumentation.
Native SDK compatibility and deployed activation require the dedicated cloud
OTLP proof; source preparation is not a hosted tracing acceptance.
