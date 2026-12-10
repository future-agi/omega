"""A deployed agent exposed as a synchronous, cancellable callable tool."""
import math
import threading
from decimal import Decimal
from urllib.parse import quote
from . import Client, RemoteAgentError


def _background(operation):
    done, outcome = threading.Event(), {}
    def work():
        try: outcome["value"] = operation()
        except BaseException as error: outcome["error"] = error
        finally: done.set()
    threading.Thread(target=work, daemon=True).start()
    return done, outcome


def _number_id(value):
    try: number = float(value)
    except OverflowError: return None
    if not math.isfinite(number): return None
    if number == 0: return "0"
    text = repr(number)
    if 1e-6 <= abs(number) < 1e21:
        text = format(Decimal(text), "f")
        return text.rstrip("0").rstrip(".") if "." in text else text
    mantissa, exponent = text.split("e")
    exponent = int(exponent)
    return mantissa.removesuffix(".0") + "e" + ("+" if exponent >= 0 else "-") + str(abs(exponent))


def _call_key(name, run_id, call_id):
    if isinstance(call_id, (int, float)) and not isinstance(call_id, bool):
        call_id = _number_id(call_id)
    if not all(isinstance(value, str) and value for value in (run_id, call_id)): return None
    key = ":".join(quote(value, safe="~()*!.'-") for value in (name, run_id, call_id))
    return key if len(key) <= 255 else None


class _RemoteTool:
    def __init__(self, client, name, description, entry, assistant, thread_id, input_schema, to_input, to_output, annotations):
        self._client, self._entry, self._thread = client, entry, thread_id
        self._preset = {"id": assistant} if isinstance(assistant, str) else assistant
        self._lookup_lock, self._looked_up = threading.Lock(), False
        self.name, self.description = name, description
        self.input_schema = input_schema if input_schema is not None else {
            "type": "object", "properties": {"input": {"type": "string", "description": "The message or task for the deployed agent."}},
            "required": ["input"], "additionalProperties": False,
        }
        self.annotations = {"openWorld": True, **(annotations or {})}
        self._input = to_input or (lambda args: args.get("input") if input_schema is None else args)
        self._output = to_output or (lambda run: run.get("output"))

    def _entry_id(self):
        if self._entry is not None or self._preset is None: return self._entry
        with self._lookup_lock:
            if not self._looked_up:
                self._entry = self._client.assistants.get(self._preset["id"])["entryId"]
                self._looked_up = True
        return self._entry

    def _answer(self, run):
        if run.get("status") == "succeeded": return self._output(run)
        status, run_id = run.get("status"), run.get("id")
        reason = next((step["error"] for step in reversed(run.get("steps") or [])
                       if step.get("status") == "failed" and isinstance(step.get("error"), str) and step["error"]), None)
        message = f"The deployed agent's run {run_id} ended {status} without an answer."
        if status == "failed" and reason: message += " " + reason
        if status in ("waiting", "paused"): message += " Answer its interrupt with interrupts.resolve, then read the run again."
        raise self._client._error(None, "run_not_succeeded", message, {"runId": run_id, "status": status})

    def execute(self, args, *, run_id=None, call_id=None, cancel_event=None):
        client, stopped = self._client, cancel_event if cancel_event is not None else threading.Event()
        observed_stop = threading.Event()
        if not isinstance(args, dict) or not callable(getattr(stopped, "is_set", None)):
            raise client._error(None, "invalid_options", "Supply object arguments and a threading.Event cancellation signal.")
        def aborted(): return client._error(None, "aborted", "The calling run stopped; any known deployed run is being cancelled.")
        if stopped.is_set(): raise aborted()
        control = Client(client._base, client._token, timeout=min(client.timeout, 10), headers=getattr(client, "_headers", None))
        lock, state = threading.Lock(), {"run_id": None, "stream": None, "cancel_sent": False}
        def cancel():
            with lock:
                remote_id, stream = state["run_id"], state["stream"]
                send = remote_id is not None and not state["cancel_sent"]
                if send: state["cancel_sent"] = True
            if send: _background(lambda: control.runs.cancel(remote_id))
            if stream is not None: _background(stream.close)
        def check_stop():
            if stopped.is_set(): observed_stop.set()
            if observed_stop.is_set():
                cancel()
                raise aborted()
        def perform():
            entry = self._entry_id()
            check_stop()
            data = {key: value for key, value in args.items() if key != "callId"}
            request = {"input": self._input(data)}
            if entry is not None: request["entry"] = entry
            if self._preset is not None: request["preset"] = self._preset
            key = _call_key(self.name, run_id, args.get("callId") if call_id is None else call_id)
            check_stop()
            # Never abandon an in-flight POST: a late run id still needs cancellation.
            run = client.runs.create(request, thread_id=self._thread, idempotency_key=key)
            with lock: state["run_id"] = run["id"]
            check_stop()
            stream = client.runs.join_stream(run["id"], idle_timeout=client.timeout)
            with lock: state["stream"] = stream
            try:
                check_stop()
                for _part in stream: check_stop()
            except Exception as error:
                check_stop()
                done, result = _background(lambda: control.runs.get(run["id"]))
                completed = done.wait(control.timeout)
                check_stop()
                ended = result.get("value") if completed else None
                if isinstance(ended, dict) and isinstance(ended.get("status"), str) and ended["status"] not in ("running", "queued"):
                    return self._answer(ended)
                cancel()
                if isinstance(error, RemoteAgentError):
                    details = error.details if isinstance(error.details, dict) else {}
                    raise client._error(error.status, error.code,
                        "The deployed run lost its stream; cancellation was requested. Retry with a new call and new call id.",
                        {**details, "runId": run["id"]}) from None
                raise
            finally:
                stream.close()
            check_stop()
            return self._answer(client.runs.get(run["id"]))
        done, result = _background(perform)
        while not done.wait(0.01): check_stop()
        check_stop()
        if "error" in result: raise result["error"]
        return result["value"]

    __call__ = execute


def as_tool(client, *, name, description, entry=None, assistant=None, thread_id=None,
            input_schema=None, to_input=None, to_output=None, annotations=None):
    def invalid(): raise RemoteAgentError(None, "invalid_options", "Use a connected client, nonempty name/description and valid tool options.")
    if not isinstance(client, Client) or not all(isinstance(value, str) and value.strip() for value in (name, description)): invalid()
    if any(value is not None and not isinstance(value, str) for value in (entry, thread_id)): invalid()
    if assistant is not None and not (isinstance(assistant, str) and assistant or isinstance(assistant, dict) and isinstance(assistant.get("id"), str) and assistant["id"]): invalid()
    if any(value is not None and not isinstance(value, dict) for value in (input_schema, annotations)): invalid()
    if any(value is not None and not callable(value) for value in (to_input, to_output)): invalid()
    return _RemoteTool(client, name, description, entry, assistant, thread_id, input_schema, to_input, to_output, annotations)
