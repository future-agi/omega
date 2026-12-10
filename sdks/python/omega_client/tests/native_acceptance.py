"""C1-C6 and a separate tool smoke check against the keyless Pydantic AI sample."""
import argparse
import json
from pathlib import Path
import sys
import time
from urllib.request import HTTPRedirectHandler, ProxyHandler, build_opener
from uuid import uuid4

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from omega_client import connect


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def poll_status(client, run_id, status, deadline):
    """Poll reads only, at 100 ms intervals, within one monotonic deadline."""
    last = {}
    timeout = client.timeout
    try:
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return last
            client.timeout = min(timeout, remaining)
            last = client.runs.get(run_id)
            if last.get("status") == status or last.get("status") in ("succeeded", "failed", "cancelled"):
                return last
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return last
            time.sleep(min(0.1, remaining))
    finally:
        client.timeout = timeout


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", required=True)
    parser.add_argument("--entry", default="agent")
    parser.add_argument("--report", required=True, type=Path)
    args = parser.parse_args()
    token = json.load(sys.stdin)["token"]
    client = connect(args.url, token, timeout=120)
    report = {"tier": "served-framework-test-model", "model_keys_forwarded": False,
              "checks": [], "tool": {"ok": False, "attempted": False},
              "ok": False, "time_to_first_token_ms": None}
    def check(name, ok, details, started):
        report["checks"].append({"id": name, "ok": bool(ok), "details": details,
                                 "ms": round((time.monotonic() - started) * 1000, 3)})
        if not ok:
            raise AssertionError(name + " did not satisfy its acceptance condition")
    try:
        started = time.monotonic()
        entries = client.entries()["entries"]
        with build_opener(ProxyHandler({}), NoRedirect()).open(client.url + "/health", timeout=15) as response:
            health = response.status
        check("C1", entries and all(entry.get("status") == "ready" for entry in entries) and health == 200,
              {"entry_ids": [entry["id"] for entry in entries], "entry_statuses": [entry.get("status") for entry in entries], "health": health}, started)

        started = time.monotonic()
        marker = "python-memory-" + uuid4().hex
        thread = client.threads.create({})
        first = client.runs.wait({"entry": args.entry, "input": "Remember " + marker}, thread_id=thread["id"])
        second = client.runs.wait({"input": "What did I say first?"}, thread_id=thread["id"])
        fresh = client.threads.create({})
        separate = client.runs.wait({"entry": args.entry, "input": "What did I say first?"}, thread_id=fresh["id"])
        retained = marker in json.dumps(second.get("output"))
        isolated = marker not in json.dumps(separate.get("output"))
        check("C2", first["status"] == second["status"] == separate["status"] == "succeeded" and retained and isolated,
              {"statuses": [first["status"], second["status"], separate["status"]], "same_thread_retained_first_input": retained, "fresh_thread_does_not_contain_marker": isolated}, started)

        started = time.monotonic()
        stream = client.runs.stream({"entry": args.entry, "input": "Hello."}, thread_id=thread["id"],
                                    stream_mode=["messages", "updates", "values"], idle_timeout=45)
        counts = {"messages": 0, "updates": 0, "values": 0, "studio.end": 0}
        try:
            for part in stream:
                event = part["event"]
                if event == "messages":
                    data = part["data"]
                    text = data.get("data", {}).get("text") if isinstance(data, dict) else None
                    if isinstance(text, str) and text:
                        counts["messages"] += 1
                        if report["time_to_first_token_ms"] is None:
                            report["time_to_first_token_ms"] = round((time.monotonic() - started) * 1000)
                elif event in counts:
                    counts[event] += 1
        finally:
            stream.close()
        check("C3", counts["messages"] > 0 and counts["updates"] > 0 and counts["values"] > 0 and counts["studio.end"] == 1, counts, started)

        started = time.monotonic()
        cancel_thread = client.threads.create({})
        slow = client.runs.create({"entry": args.entry, "input": "Please answer slowly."}, thread_id=cancel_thread["id"])
        running_at = time.monotonic()
        running = poll_status(client, slow["id"], "running", running_at + 10)
        running_ms = (time.monotonic() - running_at) * 1000
        observed_running = running.get("status") == "running" and running_ms <= 10_000
        cancel_details = {"observed_running": observed_running, "running_wait_ms": running_ms,
                          "status_before_cancel": running.get("status"), "proof_scope": "run-status-only"}
        if not observed_running:
            check("C4", False, cancel_details, started)
        # This checks the run status, not termination of the fixture's sleeping Python thread.
        cancel_at = time.monotonic()
        timeout = client.timeout
        try:
            client.timeout = 5
            client.runs.cancel(slow["id"])
            cancelled = poll_status(client, slow["id"], "cancelled", cancel_at + 5)
        finally:
            client.timeout = timeout
        cancel_ms = (time.monotonic() - cancel_at) * 1000
        cancel_details.update({"status": cancelled.get("status"), "cancel_elapsed_ms": cancel_ms})
        check("C4", observed_running and cancelled.get("status") == "cancelled" and cancel_ms <= 5000,
              cancel_details, started)

        started = time.monotonic()
        busy = client.threads.create({})
        first_run = client.runs.create({"entry": args.entry, "input": "Please answer slowly."}, thread_id=busy["id"])
        running_at = time.monotonic()
        running = poll_status(client, first_run["id"], "running", running_at + 10)
        running_ms = (time.monotonic() - running_at) * 1000
        observed_running = running.get("status") == "running" and running_ms <= 10_000
        queue_details = {"observed_running_before_enqueue": observed_running, "running_wait_ms": running_ms,
                         "status_before_enqueue": running.get("status")}
        if not observed_running:
            check("C5", False, queue_details, started)
        queued = client.runs.create({"entry": args.entry, "input": "And then?", "multitaskStrategy": "enqueue"}, thread_id=busy["id"])
        queued_done = client.runs.join(queued["id"])
        first_done = client.runs.join(first_run["id"])
        queue_details.update({"queued_at_start": queued.get("status"), "queued": queued_done.get("status"),
                              "first": first_done.get("status")})
        check("C5", observed_running and queued.get("status") == "queued" and queued_done.get("status") == first_done.get("status") == "succeeded",
              queue_details, started)

        started = time.monotonic()
        background = client.runs.create({"entry": args.entry, "input": "In the background."})
        joined = client.runs.join(background["id"])
        check("C6", background.get("status") in ("running", "queued", "succeeded") and joined.get("status") == "succeeded",
              {"started": background.get("status"), "joined": joined.get("status")}, started)

        started = time.monotonic()
        report["tool"]["attempted"] = True
        try:
            try:
                from omega_client import as_tool
            except ImportError:
                raise AssertionError("omega_client.as_tool is required for the separate tool smoke check") from None
            if not callable(as_tool):
                raise AssertionError("omega_client.as_tool must be callable")
            marker = "python-tool-" + uuid4().hex
            tool = as_tool(client, name="remote_echo", description="Return the remote agent's response to the supplied input.", entry=args.entry)
            output = tool.execute({"input": marker}, run_id="python-tool-run-" + uuid4().hex,
                                  call_id="python-tool-call-" + uuid4().hex)
            contains_marker = marker in json.dumps(output)
            report["tool"].update({"name": "remote_echo", "entry": args.entry,
                                   "output_contains_marker": contains_marker, "ok": contains_marker})
            if not contains_marker:
                raise AssertionError("Tool output did not contain its fresh input marker")
        except Exception as error:
            report["tool"]["error"] = str(error).replace(token, "[redacted]")
            raise
        finally:
            report["tool"]["ms"] = round((time.monotonic() - started) * 1000, 3)
        report["ok"] = ([item["id"] for item in report["checks"]] == ["C1", "C2", "C3", "C4", "C5", "C6"]
                        and all(item["ok"] is True for item in report["checks"]) and report["tool"]["ok"] is True)
    except Exception as error:
        report["error"] = str(error).replace(token, "[redacted]")
    args.report.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(report, indent=2)
    if token in text:
        raise RuntimeError("Report contains authentication material")
    args.report.write_text(text + "\n", encoding="utf-8")
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
