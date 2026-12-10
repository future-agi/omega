"""Test plumbing: real Client/OmegaStore, a LangGraph shim and an in-memory opener.

No installed LangGraph, live server, credentials or network are needed. This is
not real-LangGraph compatibility, ranking, persistence or authorization evidence.
Run with python3 -I; no argument prints the page's deterministic check output.
"""
import asyncio
import io
import json
import sys
import threading
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

HERE = Path(__file__).resolve().parent
SRC = HERE.parents[4] / "sdks" / "python" / "omega_client" / "src"
FIXTURES = HERE / "fixtures"
# -I ignores PYTHONPATH: explicitly admit only our checkout, stub and example.
sys.path[:0] = [str(SRC), str(FIXTURES), str(HERE)]
sys.dont_write_bytecode = True


def forbid_network(event, args):
    if event.startswith("socket."):
        raise AssertionError("Network is forbidden in the docs store check")


# asyncio creates a local wakeup socketpair, not a network connection. Create it
# before the socket guard; adapter imports and every scenario run under the guard.
LOOP = asyncio.new_event_loop() if sys.argv[1:2] == ["cancellation"] else None
sys.addaudithook(forbid_network)

import store  # noqa: E402
import langgraph.store.base as langgraph_base  # noqa: E402
import omega_client  # noqa: E402
import omega_client.langgraph_store as adapter  # noqa: E402
from omega_client import Client, RemoteAgentError  # noqa: E402

BASE = "https://store.example.test/team"
TOKEN = "synthetic-docs-store-only"
ITEMS = "/studio/v1/store/items"
STAMP = "2026-01-01T00:00:00+00:00"
VALUE = {"text": "I prefer green tea", "kind": "preference"}
MISSING = {"error": {"code": "not_found",
                     "message": "No live item has this namespace and key."}}


class Reply(io.BytesIO):
    def __init__(self, value, status=200):
        super().__init__(json.dumps(value).encode("utf-8"))
        self.status = status
        # The Client reads response headers, as on a urllib response.
        self.headers = {"Content-Type": "application/json"}


class FakeTransport:
    """Like the SDK test's opener: retain Client JSON/auth/error handling.

    The dict models only CRUD, prefix matching, equality filters and pagination.
    It does not enforce authorization, implement semantic search or persist data.
    """
    def __init__(self):
        self.rows, self.calls = {}, []
        self.refusal = None

    def missing(self, url):
        raise HTTPError(url, 404, "fixture response", {}, Reply(MISSING, 404))

    def open(self, request, *, timeout):
        url = urlsplit(request.full_url)
        query = parse_qs(url.query, keep_blank_values=True)
        if "namespace" in query:
            query["namespace"] = [json.loads(value) for value in query["namespace"]]
        body = json.loads(request.data) if request.data is not None else None
        method = request.get_method()
        self.calls.append({"method": method, "url": url.scheme + "://" + url.netloc + url.path,
                           "query": query, "body": body, "timeout": timeout,
                           "authorization": request.get_header("Authorization")})
        if self.refusal is not None:
            status, code, message = self.refusal
            self.refusal = None
            reply = Reply({"error": {"code": code, "message": message}}, status)
            raise HTTPError(request.full_url, status, "fixture response", {}, reply)
        if method == "PUT" and url.path == "/team" + ITEMS:
            identity = (tuple(body["namespace"]), body["key"])
            row = {"namespace": body["namespace"], "key": body["key"], "value": body["value"],
                   "created_at": STAMP, "updated_at": STAMP, "expiresAt": None}
            self.rows[identity] = row
            return Reply(row)
        if method in ("GET", "DELETE") and url.path == "/team" + ITEMS:
            identity = (tuple(query["namespace"][0]), query["key"][0])
            if identity not in self.rows:
                return self.missing(request.full_url)
            if method == "GET":
                return Reply(self.rows[identity])
            del self.rows[identity]
            return Reply({"deleted": True})
        if method == "POST" and url.path == "/team" + ITEMS + "/search":
            prefix = body["namespace_prefix"]
            rows = [dict(row, score=None) for row in self.rows.values()
                    if row["namespace"][:len(prefix)] == prefix
                    and all(row["value"].get(key) == value
                            for key, value in body.get("filter", {}).items())]
            start = body["offset"]
            return Reply({"mode": "list", "items": rows[start:start + body["limit"]]})
        raise AssertionError(f"Unexpected request: {method} {url.path}")


def connected(transport=None):
    client = Client(BASE, TOKEN, timeout=0.5)
    transport = FakeTransport() if transport is None else transport
    client._opener = transport
    return client, transport


def describe(item):
    if item is None:
        return None
    result = {"type": type(item).__name__, "namespace": list(item.namespace),
              "namespaceType": type(item.namespace).__name__, "key": item.key,
              "value": item.value, "created_at": item.created_at.isoformat(),
              "updated_at": item.updated_at.isoformat()}
    if hasattr(item, "score"):
        result["score"] = item.score
    return result


def walkthrough():
    client, transport = connected()
    memory = store.connect_store(client)
    construction_calls = len(transport.calls)
    namespace, key = store.choose_namespace()
    put = store.put_preference(memory, namespace, key)
    item = store.get_preference(memory, namespace, key)
    results = store.search_preferences(memory, namespace[:2])
    deleted = store.delete_preference(memory, namespace, key)
    missing = store.get_preference(memory, namespace, key)
    empty = store.search_preferences(memory, namespace[:2])
    delete_missing = store.delete_preference(memory, namespace, key)
    return {"constructionCalls": construction_calls, "namespace": list(namespace), "key": key,
            "put": put, "get": describe(item), "search": [describe(row) for row in results],
            "delete": deleted, "afterDelete": describe(missing), "searchAfterDelete": empty,
            "deleteMissing": delete_missing, "remainingRows": len(transport.rows),
            "calls": transport.calls,
            "sources": {"client": str(Path(omega_client.__file__).resolve()),
                        "adapter": str(Path(adapter.__file__).resolve()),
                        "langgraph": str(Path(langgraph_base.__file__).resolve())}}


def refusals():
    try:
        store.connect_store(object())
    except TypeError:
        invalid_client_rejected = True
    else:
        raise AssertionError("OmegaStore accepted an object that is not a Client")
    client, transport = connected()
    memory = store.connect_store(client)
    namespace, key = store.choose_namespace()
    errors = []
    for name, operation in (("get", store.get_preference), ("delete", store.delete_preference)):
        for status, code in ((404, "not_found"), (401, "unauthorized"), (403, "forbidden")):
            transport.refusal = (status, code, "Store route or access is unavailable.")
            try:
                operation(memory, namespace, key)
            except RemoteAgentError as error:
                errors.append({"operation": name, "status": error.status, "code": error.code})
            else:
                raise AssertionError(f"{name} swallowed {status}/{code}")
    return {"invalidClientRejected": invalid_client_rejected,
            "errors": errors, "calls": transport.calls}


def discriminator(operation_name, guard):
    cases = {
        "status": (403, "not_found", MISSING["error"]["message"]),
        "code": (404, "forbidden", MISSING["error"]["message"]),
        "message": (404, "not_found", "Store route or access is unavailable."),
    }
    operations = {"get": store.get_preference, "delete": store.delete_preference}
    client, transport = connected()
    memory = store.connect_store(client)
    namespace, key = store.choose_namespace()
    transport.refusal = cases[guard]
    try:
        operations[operation_name](memory, namespace, key)
    except RemoteAgentError as error:
        return {"error": {"operation": operation_name, "status": error.status,
                          "code": error.code, "message": str(error)}, "calls": transport.calls}
    raise AssertionError(f"{operation_name} swallowed a response with wrong {guard}")


def partial_write():
    class FailSecondTransport(FakeTransport):
        def open(self, request, *, timeout):
            if len(self.calls) == 1:
                self.refusal = (403, "forbidden", "Batch access is unavailable.")
            return super().open(request, timeout=timeout)

    client, transport = connected(FailSecondTransport())
    memory = store.connect_store(client)
    namespace, key = store.choose_namespace()
    try:
        memory.batch([langgraph_base.PutOp(namespace, key, VALUE),
                      langgraph_base.GetOp(namespace, key),
                      langgraph_base.PutOp(namespace, "not-attempted", VALUE)])
    except RemoteAgentError as error:
        return {"error": {"status": error.status, "code": error.code, "message": str(error)},
                "rows": list(transport.rows.values()), "calls": transport.calls}
    raise AssertionError("Batch swallowed a later operation's refusal")


async def cancellation():
    loop = asyncio.get_running_loop()
    loop_thread = threading.get_ident()
    entered, finished = asyncio.Event(), asyncio.Event()
    release = threading.Event()
    worker_threads = []

    class BlockingTransport(FakeTransport):
        def open(self, request, *, timeout):
            worker_threads.append(threading.get_ident())
            if len(self.calls) == 1:
                loop.call_soon_threadsafe(entered.set)
                if not release.wait(10):
                    raise AssertionError("Timed out waiting to release the in-flight write")
            response = super().open(request, timeout=timeout)
            if len(self.calls) == 2:
                loop.call_soon_threadsafe(finished.set)
            return response

    client, transport = connected(BlockingTransport())
    memory = store.connect_store(client)
    namespace, key = store.choose_namespace()
    task = asyncio.create_task(memory.abatch([
        langgraph_base.PutOp(namespace, key, VALUE),
        langgraph_base.PutOp(namespace, "after-cancel", VALUE),
    ]))
    try:
        # No sleeps: cancel only after the first write and entry into the second.
        await asyncio.wait_for(entered.wait(), timeout=10)
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            cancelled = True
        else:
            raise AssertionError("Cancelled abatch did not propagate CancelledError")
        rows_before_release = list(transport.rows.values())
        calls_before_release = list(transport.calls)
    finally:
        release.set()
    await asyncio.wait_for(finished.wait(), timeout=10)
    return {"cancelled": cancelled, "workerOffLoop": bool(worker_threads) and
            all(thread != loop_thread for thread in worker_threads),
            "workerFinished": finished.is_set(), "rowsBeforeRelease": rows_before_release,
            "callsBeforeRelease": calls_before_release,
            "rows": list(transport.rows.values()), "calls": transport.calls}


def main():
    scenario = sys.argv[1] if len(sys.argv) > 1 else "check"
    if scenario == "discriminator":
        print(json.dumps(discriminator(sys.argv[2], sys.argv[3])))
        return
    if scenario == "partial-write":
        print(json.dumps(partial_write()))
        return
    if scenario == "cancellation":
        try:
            facts = LOOP.run_until_complete(cancellation())
        finally:
            LOOP.run_until_complete(LOOP.shutdown_default_executor())
            LOOP.close()
        print(json.dumps(facts))
        return
    if scenario == "refusals":
        print(json.dumps(refusals()))
        return
    if scenario not in ("check", "walkthrough"):
        raise SystemExit(f"Unknown scenario: {scenario}")
    facts = walkthrough()
    if scenario == "walkthrough":
        print(json.dumps(facts))
        return
    print(f"put: {facts['put']}")
    print(f"get: {facts['get']['value']['text']}")
    print("search: " + ", ".join(item["key"] for item in facts["search"]))
    print(f"delete: {facts['delete']}")
    print(f"get after delete: {facts['afterDelete']}")
    print(f"search after delete: {len(facts['searchAfterDelete'])}")
    print(f"delete missing: {facts['deleteMissing']}")


if __name__ == "__main__":
    main()
