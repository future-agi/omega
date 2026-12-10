# Filter runs from code
<!-- page: type=how-to status=ready evidence=unit applies-to=sdk backed-by=examples/docs/how-to/deploy/filter-runs -->

Find a deployment's runs by status, tracing project, feedback, entry and creation time from TypeScript or Python.

## When to use

- **You want the failed runs, or the runs a user rated**, from your own code.
- **You want every matching run**, page after page, without writing the paging loop.

## When not to use

- **You want one search in a terminal** (`omega runs search`).
- **You want one run's result** ([Call a deployed agent from code](../../deploy/connect-to-a-deployment.md)).

## Before you start

- A built checkout with `omega` ([Installation](../../get-started/installation.md)); in new shells define `omega() { node /path/to/omega/packages/cli/dist/index.js "$@"; }`.
- `omega serve` running `examples/docs/deploy/omega-deploy/support-bot` (keyless `echo`, entry `support`) with `OMEGA_URL` and `OMEGA_TOKEN`:

  <!-- verified-by: examples/docs/how-to/deploy/filter-runs/filter-runs.test.ts -->
  ```bash
  OMEGA_SERVE_TOKEN="$(omega serve token --file .omega/serve/token)" omega serve \
    --project examples/docs/deploy/omega-deploy/support-bot --host 127.0.0.1 --port 8787 --store .omega/support-bot.sqlite
  ```

  In a second terminal at the repository root:

  <!-- verified-by: examples/docs/how-to/deploy/filter-runs/filter-runs.test.ts -->
  ```bash
  export OMEGA_URL=http://127.0.0.1:8787 OMEGA_TOKEN="$(cat .omega/serve/token)"
  curl -s -o /dev/null -w '%{http_code}\n' -H "authorization: Bearer $OMEGA_TOKEN" "$OMEGA_URL/studio/v1/runs?limit=1"  # 200
  ```
- `@omega/sdk` (TypeScript) or `omega_client` ([Connect from Python](../../deploy/connect-from-python.md)). Run the full scripts from the repo root:

  <!-- verified-by: examples/docs/how-to/deploy/filter-runs/filter-runs.test.ts -->
  ```bash
  pnpm exec tsx examples/docs/how-to/deploy/filter-runs/filter-runs.ts
  OMEGA_PY_CLIENT=$PWD/sdks/python/omega_client/src python3 -I examples/docs/how-to/deploy/filter-runs/filter_runs.py
  ```

## Steps

### Create the runs to filter

A run exists once `runs.wait`, `runs.create`, a deployment request or `omega run` starts it. Feedback is a separate record: the example posts thumbs-down on its second run.

<!-- include: examples/docs/how-to/deploy/filter-runs/filter-runs.ts#L4-L16 -->
```ts
// Step 1: two answered runs, and thumbs-down feedback on the second (`omega runs feedback add` writes the same).
export async function createRuns(client: RemoteAgentClient, url: string, token: string) {
  const before = new Date();
  const first = await client.runs.wait({ entry: "support", input: "Where is order 42?", preset: null });
  const second = await client.runs.wait({ entry: "support", input: "When does order 43 ship?", preset: null });
  const response = await fetch(`${url}/studio/v1/runs/${encodeURIComponent(second.id)}/feedback`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ key: "thumbs", value: "down" })
  });
  if (response.status !== 201) throw new Error(`feedback was not recorded: HTTP ${response.status}`);
  return { before, runIds: [first.id, second.id] };
}
```

<!-- include: examples/docs/how-to/deploy/filter-runs/filter_runs.py#L13-L25 -->
```python
# Step 1: two answered runs, and thumbs-down feedback on the second (`omega runs feedback add` writes the same).
def create_runs(client, url, token):
    before = datetime.now(timezone.utc)
    first = client.runs.wait({"entry": "support", "input": "Where is order 42?", "preset": None})
    second = client.runs.wait({"entry": "support", "input": "When does order 43 ship?", "preset": None})
    request = urllib.request.Request(
        f"{url}/studio/v1/runs/{second['id']}/feedback", method="POST",
        data=json.dumps({"key": "thumbs", "value": "down"}).encode(),
        headers={"authorization": f"Bearer {token}", "content-type": "application/json"},
    )
    with urllib.request.urlopen(request) as response:
        assert response.status == 201, f"feedback was not recorded: HTTP {response.status}"
    return before, [first["id"], second["id"]]
```

The support-bot does not fail, so `errorOnly: true` gives `total` 0. On a fresh `--store` the feedback filter returns the one rated run: the TypeScript example prints `failed.total` 0, `rated.total` 1 and `older` `[]`. Each further run adds two runs and one rating, so Python after it prints `rated.total` 2 and the earlier ids in `older`.

### Filter on the server with runs.list

`runs.list` sends these filters to the server, which applies them before it takes the page:

| Filter | TypeScript | Python |
| --- | --- | --- |
| Run status, or a list of statuses | `status` | `status` |
| Failed runs only (the same as status `failed`) | `errorOnly: true` | `error_only=True` |
| Runs recorded into a tracing project | `project` | `project` |
| Runs with feedback under a key, and optionally a text value | `feedback: { key, value }` | `feedback={"key": ..., "value": ...}` |
| One trace's runs | `traceId` | `trace_id` |
| One thread's runs (status, limit and offset only) | `threadId` | `thread_id` |

<!-- include: examples/docs/how-to/deploy/filter-runs/filter-runs.ts#L18-L23 -->
```ts
// Step 2: runs.list sends status, feedback, project and traceId; the server filters before it takes the page.
export async function listRuns(client: RemoteAgentClient) {
  const failed = await client.runs.list({ errorOnly: true, limit: 20 });
  const rated = await client.runs.list({ feedback: { key: "thumbs", value: "down" } });
  return { failed, rated };
}
```

<!-- include: examples/docs/how-to/deploy/filter-runs/filter_runs.py#L28-L32 -->
```python
# Step 2: runs.list sends status, feedback, project and trace_id; the server filters before it takes the page.
def list_runs(client):
    failed = client.runs.list(error_only=True, limit=20)
    rated = client.runs.list(feedback={"key": "thumbs", "value": "down"})
    return failed, rated
```

One page answers: `runs`, `total` and `nextOffset` (null on the last).

The accepted `status` values are `succeeded`, `failed`, `waiting`, `running`, `paused`, `interrupted`, `cancelled` and `queued`. LangGraph's `success`, `error` and `pending` are aliases for `succeeded`, `failed` and `queued`. Give one value, or distinct values in a list (`status: ["failed", "cancelled"]`) to match any. Any other value throws `RemoteAgentError` (`invalid_request`) before the request; `timeout` suggests `failed` or `cancelled`.

### Walk every page with runs.iterate

`runs.iterate` takes the same filters and reads page after page (`limit` is the page size, default 100). It also takes three filters that it applies to each page in your process:

- `entryId` (`entry_id`): a glob over the run's entry id; `*` matches any run of characters and `?` one character.
- `since`: runs created at or after a time.
- `before`: runs created before a time.

A time is a `Date` (Python: timezone-aware `datetime`), epoch milliseconds or ISO 8601 text.

<!-- include: examples/docs/how-to/deploy/filter-runs/filter-runs.ts#L25-L34 -->
```ts
// Step 3: runs.iterate reads page after page, and applies entryId, since and before to each page.
export async function iterateRuns(client: RemoteAgentClient, since: Date) {
  const recent: string[] = [];
  for await (const run of client.runs.iterate({ entryId: "supp*", since, limit: 1 })) {
    recent.push(run.id);
  }
  const older: string[] = [];
  for await (const run of client.runs.iterate({ before: since })) older.push(run.id);
  return { recent, older };
}
```

<!-- include: examples/docs/how-to/deploy/filter-runs/filter_runs.py#L35-L39 -->
```python
# Step 3: runs.iterate reads page after page, and applies entry_id, since and before to each page.
def iterate_runs(client, since):
    recent = [run["id"] for run in client.runs.iterate(entry_id="supp*", since=since, limit=1)]
    older = [run["id"] for run in client.runs.iterate(before=since)]
    return recent, older
```

The async client takes `async for run in client.runs.iterate(...)`; breaking out stops the requests.

The list pages by offset, newest first: each run id is yielded once, and a run created during iteration can be missed; start again to see it.

### A filter the call cannot apply

`runs.list` refuses `entryId`, `since` and `before`, and both calls refuse `tags` and `metadata`, by name and before any request:

<!-- include: examples/docs/how-to/deploy/filter-runs/filter-runs.ts#L36-L44 -->
```ts
// Step 4: a filter the call cannot apply is refused by name, before any request.
export async function refusedFilter(client: RemoteAgentClient) {
  try {
    await client.runs.list({ entryId: "support" } as Parameters<RemoteAgentClient["runs"]["list"]>[0]);
    return "not refused";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
```

<!-- include: examples/docs/how-to/deploy/filter-runs/filter_runs.py#L42-L48 -->
```python
# Step 4: a filter the call cannot apply is refused by name, before any request.
def refused_filter(client):
    try:
        client.runs.list(entry_id="support")
        return "not refused"
    except Exception as error:  # the client's typed error, with the filter's name
        return str(error)
```

## Check that it works

The test needs no running `omega serve`. It starts a real local, keyless support-bot server behind a token digest, writes thumbs-down feedback on one run, and runs both examples against it. It reports `pass 6` and `fail 0`.

<!-- verified-by: examples/docs/how-to/deploy/filter-runs/filter-runs.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts --test \
  examples/docs/how-to/deploy/filter-runs/filter-runs.test.ts
```

## Limits

- The server filters `status`, `project`, `feedback` and `traceId`; `runs.iterate` applies `entryId`, `since` and `before` on the client, so a narrow one still reads every page the server filters return.
- Run list items carry no tags or metadata.
- `project` and `feedback` are not used with `threadId`, and `errorOnly` is not used with `status`.
- `limit` is 1 to 1000.

## If something goes wrong

- **`invalid_request` naming a filter.** Indicates the call does not accept that filter.
- **401 or 403.** Token mismatch (`AuthenticationError`/`PermissionDeniedError` in Python; error hides token). A 401 reports `invalid_token` (bad token) or `unauthorized` (missing token or project-auth deployment).
- **`invalid_token` at `connect`.** Passing the `sha256:` digest instead of the raw token fails locally (`status` null) or returns 401 `invalid_token`/`unauthorized`. Load `OMEGA_TOKEN` from `.omega/serve/token`.
- **Fewer runs than expected.** `since`/`before` compare against `createdAt`; `before` is exclusive.

## Related

<!-- cards -->
- [Page, filter and count from code](page-filter-and-count-from-code.md): pages and totals for runs, threads, crons and assistants.
- [Connect from Python](../../deploy/connect-from-python.md): install and use the Python client.
- [SDK and core exports](../../reference/sdk-api.md): the TypeScript SDK's public contracts.
<!-- /cards -->
