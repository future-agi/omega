# Use Omega memory as a LangGraph store
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/memory/use-omega-as-a-langgraph-store/store.py evidence=ci applies-to=sdk -->

Give a LangGraph agent long-term memory through Omega's authenticated agent-server store when you want to keep its LangGraph store interface.

## Before you start

- Use Python 3.10 or newer and an already-running Omega agent server with the store routes.
- Install the published Python client with LangGraph support via `pip install "omega-client[langgraph]"` (or from a source checkout: `python3 -m pip install "./sdks/python/omega_client[langgraph]"`).
- Have a connected, synchronous `omega_client.Client` authorized to access a disposable namespace. Do not use an existing application's keys for this walkthrough.

<details><summary>Source</summary>

**Source-only prerequisites:** package and extra: `sdks/python/omega_client/pyproject.toml:1`. Source installation and registry caveat: `sdks/python/omega_client/README.md:3-5`. Client requirement: `sdks/python/omega_client/src/omega_client/langgraph_store.py:74-81`. Server availability and authorization are operator prerequisites, not outcomes verified by the offline check.

</details>

## Steps

<!-- steps -->
### Construct the adapter

Pass your connected client to `connect_store`. Construction sends no request. Keep the returned store for the remaining steps.

<!-- include: examples/docs/how-to/memory/use-omega-as-a-langgraph-store/store.py#L1-L6 -->
```python
# Use an already-connected, authorized omega_client.Client.
from omega_client.langgraph_store import OmegaStore


def connect_store(client):
    return OmegaStore(client)
```

### Choose the namespace and key

Use `choose_namespace()` to get the absolute namespace tuple and separate key. Replace `example-user` with a disposable namespace you control. The adapter forwards tuple segments as an array and the key as written; it derives no scopes, tenant ids or record ids. **Source-only authorization boundary:** namespace names are not authorization grants; authorize the client separately.

<!-- include: examples/docs/how-to/memory/use-omega-as-a-langgraph-store/store.py#L9-L10 -->
```python
def choose_namespace():
    return ("users", "example-user", "preferences"), "tea"
```

### Put a preference

Call `put_preference` with the store, namespace and key. It sends the value to the server and returns `None`.

<!-- include: examples/docs/how-to/memory/use-omega-as-a-langgraph-store/store.py#L13-L14 -->
```python
def put_preference(store, namespace, key):
    return store.put(namespace, key, {"text": "I prefer green tea", "kind": "preference"})
```

### Get the same key

Call `get_preference` with the same arguments. The returned `Item` carries your namespace as a tuple, your key and the stored value. An item-specific missing response becomes `None`.

<!-- include: examples/docs/how-to/memory/use-omega-as-a-langgraph-store/store.py#L17-L18 -->
```python
def get_preference(store, namespace, key):
    return store.get(namespace, key)
```

### Search the parent namespace

Call `search_preferences` with the store and `namespace[:2]`. The adapter forwards that prefix, the filter and the limit. This example lists preference items without a semantic query and returns the stored item as a `SearchItem`.

<!-- include: examples/docs/how-to/memory/use-omega-as-a-langgraph-store/store.py#L21-L22 -->
```python
def search_preferences(store, namespace_prefix):
    return store.search(namespace_prefix, filter={"kind": "preference"}, limit=10)
```

### Delete the disposable key

Call `delete_preference` with the original namespace and key; it returns `None`. Get the key again and check for `None`. Repeating this delete also returns `None` for the item-specific missing response. Delete only the key you created; this is cleanup, not rollback of unrelated writes.

<!-- include: examples/docs/how-to/memory/use-omega-as-a-langgraph-store/store.py#L25-L26 -->
```python
def delete_preference(store, namespace, key):
    return store.delete(namespace, key)
```
<!-- /steps -->

<details><summary>Source</summary>

Constructor: `sdks/python/omega_client/src/omega_client/langgraph_store.py:74-81`. Namespace conversion and CRUD dispatch: `sdks/python/omega_client/src/omega_client/langgraph_store.py:91-139`. **Source-only authorization boundary:** `sdks/python/omega_client/src/omega_client/langgraph_store.py:1-6`. Walkthrough assertions (construction, namespace/key, values, missing responses, cleanup and exact requests): `examples/docs/how-to/memory/use-omega-as-a-langgraph-store/store.test.ts:58-87`.

</details>

## Check that it works

From the checkout root, run the example's offline driver. It supplies a test transport and LangGraph shim for the real client and adapter, then calls the functions in order; you need Python but no LangGraph install, API key or running server.

<!-- verified-by: examples/docs/how-to/memory/use-omega-as-a-langgraph-store/store.test.ts -->
```bash
python3 -I examples/docs/how-to/memory/use-omega-as-a-langgraph-store/drive.py
```

<!-- output-of: python3 -I examples/docs/how-to/memory/use-omega-as-a-langgraph-store/drive.py -->
```text
put: None
get: I prefer green tea
search: tea
delete: None
get after delete: None
search after delete: 0
delete missing: None
```

## Limits

> [!WARNING]
> **Limits.**
> - The offline check uses the real adapter and client with a minimal test-only LangGraph shim and an in-memory transport. It does not prove real-LangGraph compatibility, server persistence, authorization or ranking.
> - **Source-only adapter boundary:** the adapter forwards namespace and search arguments without locally enforcing server page or namespace limits. The offline check does not establish server limits, policy, ranking, filtering or pagination enforcement.
> - **Source-only index boundary:** the adapter copies a supplied `index` option into the PUT body without validating index-path syntax. This check does not establish which paths a server accepts.
> - Batches dispatch sequentially and stop at the first error, without adapter retries or automatic rollback. The partial-write check retains an earlier write in the in-memory transport after a later refusal; this is not server durability proof. Inspect affected keys before retrying; compensate explicitly for writes you need to undo.
> - `abatch` runs `batch` in a worker thread. The cancellation check cancels the awaiting task while the second write is blocked, then observes that write complete after release. Cancellation is not rollback; this check uses a test transport, not live HTTP.

<details><summary>Source</summary>

**Source-only adapter/index boundaries:** forwarding without local page, namespace or index-path validation: `sdks/python/omega_client/src/omega_client/langgraph_store.py:97-139`. Batch and worker dispatch: `sdks/python/omega_client/src/omega_client/langgraph_store.py:83-89`. Partial-write assertions: `examples/docs/how-to/memory/use-omega-as-a-langgraph-store/store.test.ts:148-153`. Cancellation assertions: `examples/docs/how-to/memory/use-omega-as-a-langgraph-store/store.test.ts:160-171`. Shim origins: `examples/docs/how-to/memory/use-omega-as-a-langgraph-store/store.test.ts:58-62`; exact check output: `examples/docs/how-to/memory/use-omega-as-a-langgraph-store/store.test.ts:113-116`. Separate SDK assertions use real LangGraph: `sdks/python/omega_client/tests/test_langgraph_store.py:107-116`, `sdks/python/omega_client/tests/test_langgraph_store.py:130-139`; the offline check does not execute that suite.

</details>

## If something goes wrong

- `ImportError`: install the optional `langgraph` extra for your application; the offline check's shim is not an application dependency.
- `TypeError`: supply an `omega_client.Client` to the adapter.
- `RemoteAgentError`: only `404` / `not_found` with the exact message `No live item has this namespace and key.` becomes a missing get or ignored delete. A wrong status, code or message propagates for both operations. **Source-only interpretation:** the adapter cannot distinguish an absent item from a policy-hidden item with that same response; this does not verify server policy enforcement.

<details><summary>Source</summary>

Missing-item discriminator and **source-only interpretation**: `sdks/python/omega_client/src/omega_client/langgraph_store.py:26-30`. Import and client checks: `sdks/python/omega_client/src/omega_client/langgraph_store.py:64-81`. Error propagation: `sdks/python/omega_client/src/omega_client/langgraph_store.py:97-117`. Independent status/code/message refusal assertions and one-call checks for get and delete: `examples/docs/how-to/memory/use-omega-as-a-langgraph-store/store.test.ts:132-135`. Accepted missing responses: `examples/docs/how-to/memory/use-omega-as-a-langgraph-store/store.test.ts:74-76`. Client rejection: `examples/docs/how-to/memory/use-omega-as-a-langgraph-store/store.test.ts:94`. Missing-extra assertions: `sdks/python/omega_client/tests/test_langgraph_store.py:330-335`, `sdks/python/omega_client/tests/test_langgraph_store.py:343-345`.

</details>

## Related

<!-- cards -->
- [Remember a user](remember-a-user.md): user profiles in Omega's native agent memory flow.
- [Serve memory over HTTP](serve-memory-over-http.md): a separate HTTP bridge over `MemoryStore`, not these agent-server store routes.
<!-- /cards -->
