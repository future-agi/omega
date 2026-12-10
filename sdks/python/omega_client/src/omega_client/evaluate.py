"""Run a local function over examples and score each output with local functions, without a server.

``evaluate`` runs ``target`` on each example, scores its output with ``evaluators`` and returns every output, score and
error with a summary; ``aevaluate`` is the asyncio twin. A dataset name reads its rows from a connected client. An
example whose target or evaluator raises records the error and the run goes on.

An example is a dict with an ``input`` and, optionally, a ``reference``, an ``id`` and ``metadata``. The target is
called with the input, or with the input and the example when it takes two positional arguments. An evaluator is called
with the keyword arguments among ``input``, ``output``, ``reference`` and ``example`` that it declares (all four for
``**kwargs``), and returns a number or a bool (keyed by ``evaluator.key``, the function's name, or ``score``), one
``{"key", "score", "comment"}`` dict, or a list of them.
"""
from __future__ import annotations

import asyncio
import inspect
import math
import uuid
from concurrent.futures import ThreadPoolExecutor
from time import perf_counter
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple, Union

__all__ = ["evaluate", "aevaluate"]

_DEFAULT_CONCURRENCY = 4
_ARGUMENTS = ("input", "output", "reference", "example")


def _checked(target, data, evaluators, name, max_concurrency, client, asynchronous):
    if not callable(target):
        raise TypeError("evaluate's target is a function that takes an example's input.")
    if not asynchronous and inspect.iscoroutinefunction(target):
        raise TypeError("evaluate's target is an async function: use aevaluate.")
    if not isinstance(evaluators, (list, tuple)) or not all(callable(item) for item in evaluators):
        raise TypeError("evaluate's evaluators is a list of functions.")
    if isinstance(data, str):
        if data == "":
            raise TypeError("evaluate's data is a list of examples, or a dataset name.")
        if client is None or not hasattr(getattr(client, "datasets", None), "get"):
            raise TypeError("evaluate reads a dataset through a connected client: pass client=connect(...) with the dataset name.")
        if not asynchronous and inspect.iscoroutinefunction(client.datasets.get):
            raise TypeError("evaluate reads a dataset through a synchronous client; with an AsyncClient, use await aevaluate(...).")
    elif not isinstance(data, (list, tuple)) or not all(isinstance(item, dict) and "input" in item for item in data):
        raise TypeError("evaluate's data is a list of examples, each a dict with an input, or a dataset name.")
    if isinstance(max_concurrency, bool) or not isinstance(max_concurrency, int) or max_concurrency < 1:
        raise TypeError("max_concurrency is a positive integer.")
    if name is not None and (not isinstance(name, str) or name == ""):
        raise TypeError("evaluate's name is a non-empty string.")
    return name if name is not None else "evaluate-" + uuid.uuid4().hex[:8]


def _examples_of(rows) -> List[Dict[str, Any]]:
    return [{"id": row["id"], "input": row["input"], **({} if row.get("output") is None else {"reference": row["output"]})} for row in rows["rows"]]


def _awaited_in_sync(value, what):
    """An awaitable result of a sync run is closed and refused: only aevaluate awaits."""
    if inspect.isawaitable(value):
        if inspect.iscoroutine(value):
            value.close()
        raise TypeError(f"{what} returned a coroutine: use aevaluate for async functions.")
    return value


def _call_target(target, example):
    try:
        parameters = list(inspect.signature(target).parameters.values())
    except (TypeError, ValueError):
        parameters = []
    required = [p for p in parameters if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD) and p.default is p.empty]
    if len(required) >= 2:
        return target(example["input"], example)
    if any(p.name == "example" and p.kind in (p.POSITIONAL_OR_KEYWORD, p.KEYWORD_ONLY) for p in parameters):
        return target(example["input"], example=example)
    return target(example["input"])


def _call_evaluator(evaluator, example, output):
    values = {"input": example["input"], "output": output, "reference": example.get("reference"), "example": example}
    try:
        parameters = inspect.signature(evaluator).parameters
    except (TypeError, ValueError):
        return evaluator(**values)
    if any(p.kind == p.VAR_KEYWORD for p in parameters.values()):
        return evaluator(**values)
    return evaluator(**{key: values[key] for key in _ARGUMENTS if key in parameters})


def _scores_of(returned, name) -> List[Dict[str, Any]]:
    out = []
    for item in returned if isinstance(returned, list) else [returned]:
        body = item if isinstance(item, dict) else {"score": item}
        score = body.get("score")
        if isinstance(score, bool):
            score = 1 if score else 0
        if not isinstance(score, (int, float)) or not math.isfinite(score):
            raise TypeError("it returned a value that is not a score: return a number, a bool, {key, score, comment} or a list of those")
        key = body["key"] if isinstance(body.get("key"), str) and body["key"] != "" else name
        out.append({"key": key, "score": score, **({"comment": body["comment"]} if isinstance(body.get("comment"), str) else {})})
    return out


def _message_of(error: BaseException) -> str:
    """The error's text, or ``<unprintable ExcType>`` when its ``__str__`` raises: one bad exception ends one example only."""
    try:
        return str(error)
    except Exception:
        return f"<unprintable {type(error).__name__}>"


def _error_of(error: BaseException) -> Dict[str, str]:
    return {"type": type(error).__name__, "message": _message_of(error)}


def _static_key(evaluator) -> Optional[str]:
    try:
        key = getattr(evaluator, "key", None)
    except Exception:
        key = None
    if isinstance(key, str) and key != "":
        return key
    try:
        name = getattr(evaluator, "__name__", "")
    except Exception:
        name = ""
    return None if not isinstance(name, str) or name in ("", "<lambda>") else name


def _finalize_rows(entries, static_keys) -> List[Dict[str, Any]]:
    observed: Dict[int, set] = {}
    for _row_item, _failures, slot_keys in entries:
        for slot, keys in slot_keys.items():
            observed.setdefault(slot, set()).update(keys)
    resolved = {slot: next(iter(keys)) for slot, keys in observed.items() if static_keys[slot] is None and len(keys) == 1}
    rows = []
    for row_item, failures, _slot_keys in entries:
        if failures:
            row_item["evaluatorErrors"] = [{"evaluator": resolved.get(slot, label), "message": message} for slot, label, message in failures]
        rows.append(row_item)
    return rows


def _row(index, example, began, output=None, scores=None, error=None, evaluator_errors=None):
    row = {"index": index, "example": example, "output": output, "scores": scores or [], "evaluatorErrors": evaluator_errors or [],
           "durationMs": (perf_counter() - began) * 1000}
    if error is not None:
        row["error"] = error
    return row


def _summary(rows) -> Dict[str, Any]:
    sums: Dict[str, List[float]] = {}
    for row in rows:
        for score in row["scores"]:
            sums.setdefault(score["key"], []).append(score["score"])
    failed = sum(1 for row in rows if "error" in row)
    evaluator_errors: Dict[str, int] = {}
    for row in rows:  # each evaluator name counts once per example, however many of its calls failed there
        for evaluator in dict.fromkeys(failure["evaluator"] for failure in row["evaluatorErrors"]):
            evaluator_errors[evaluator] = evaluator_errors.get(evaluator, 0) + 1
    return {"total": len(rows), "succeeded": len(rows) - failed, "failed": failed, "notRun": 0, "evaluatorErrors": evaluator_errors,
            "scores": {key: {"count": len(v), "mean": sum(v) / len(v), "min": min(v), "max": max(v)} for key, v in sums.items()}}


def _result(name, started, clock, rows):
    return {"name": name, "startedAt": started, "durationMs": (perf_counter() - clock) * 1000, "results": rows, "summary": _summary(rows)}


def _stamp() -> str:
    moment = datetime.now(timezone.utc)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"


def evaluate(target: Callable[..., Any], data: Union[Sequence[Dict[str, Any]], str], evaluators: Sequence[Callable[..., Any]], *,
             name: Optional[str] = None, max_concurrency: int = _DEFAULT_CONCURRENCY, client: Any = None) -> Dict[str, Any]:
    """Run ``target`` on each example and score each output with ``evaluators``, up to ``max_concurrency`` examples at
    once in threads. Returns ``{name, startedAt, durationMs, results, summary}``: a row per example in the data's order
    (``index``, ``example``, ``output``, ``scores``, ``evaluatorErrors``, ``durationMs`` and, when the target raised,
    ``error``) and a ``summary`` of counts (``total``, ``succeeded``, ``failed``, ``notRun``, which is 0 because a Python run
    has no stop signal, and ``evaluatorErrors``) and per-key score statistics. ``summary["evaluatorErrors"]`` counts, per
    evaluator name, the examples where it raised or returned something that is not a score; those examples add nothing to
    its keys in ``summary["scores"]``.

    There is no stop signal: an interrupt (Ctrl+C) raises ``KeyboardInterrupt`` and returns no results; examples already
    running in a thread finish there, and the examples queued behind them are cancelled."""
    run_name = _checked(target, data, evaluators, name, max_concurrency, client, False)
    if isinstance(data, str):
        rows = client.datasets.get(data)
        if inspect.isawaitable(rows):
            if inspect.iscoroutine(rows):
                rows.close()
            raise TypeError("evaluate reads a dataset through a synchronous client; with an AsyncClient, use await aevaluate(...).")
        examples = _examples_of(rows)
    else:
        examples = list(data)
    started, clock = _stamp(), perf_counter()
    static_keys = [_static_key(evaluator) for evaluator in evaluators]

    def run_one(index):
        example, began = examples[index], perf_counter()
        try:
            output = _awaited_in_sync(_call_target(target, example), "the target")
        except Exception as error:
            return (_row(index, example, began, error=_error_of(error)), [], {})
        scores, failures, slot_keys = [], [], {}
        for slot, evaluator in enumerate(evaluators):
            label = static_keys[slot] if static_keys[slot] is not None else "score"
            try:
                produced = _scores_of(_awaited_in_sync(_call_evaluator(evaluator, example, output), f"evaluator {label}"), label)
                scores.extend(produced)
                if static_keys[slot] is None:
                    slot_keys.setdefault(slot, set()).update(entry["key"] for entry in produced)
            except Exception as error:
                failures.append((slot, label, _message_of(error)))
        return (_row(index, example, began, output, scores, None, []), failures, slot_keys)

    pool = ThreadPoolExecutor(max_workers=max(1, min(max_concurrency, len(examples))))
    try:
        entries = list(pool.map(run_one, range(len(examples))))
    except BaseException:
        pool.shutdown(wait=True, cancel_futures=True)  # an interrupt lets the running examples finish and starts no other
        raise
    pool.shutdown()
    return _result(run_name, started, clock, _finalize_rows(entries, static_keys))


async def aevaluate(target: Callable[..., Any], data: Union[Sequence[Dict[str, Any]], str], evaluators: Sequence[Callable[..., Any]], *,
                    name: Optional[str] = None, max_concurrency: int = _DEFAULT_CONCURRENCY, client: Any = None) -> Dict[str, Any]:
    """The asyncio twin of ``evaluate``: the target and the evaluators may be ``async def`` or plain functions (a plain
    target runs in a thread), and ``client`` may be a synchronous or an async client. Cancelling the call raises
    ``CancelledError`` and returns no results: every example still running is cancelled with it."""
    run_name = _checked(target, data, evaluators, name, max_concurrency, client, True)
    if isinstance(data, str):
        rows_of = client.datasets.get(data)
        examples = _examples_of(await rows_of if inspect.isawaitable(rows_of) else rows_of)
    else:
        examples = list(data)
    started, clock = _stamp(), perf_counter()
    static_keys = [_static_key(evaluator) for evaluator in evaluators]
    gate = asyncio.Semaphore(max_concurrency)

    async def settled(value):
        return await value if inspect.isawaitable(value) else value

    async def run_one(index):
        async with gate:
            example, began = examples[index], perf_counter()
            try:
                if inspect.iscoroutinefunction(target):
                    output = await _call_target(target, example)
                else:
                    output = await settled(await asyncio.to_thread(_call_target, target, example))
            except Exception as error:
                return (_row(index, example, began, error=_error_of(error)), [], {})
            except asyncio.CancelledError as error:
                # A cancellation of this call ends it; one raised inside the target (an awaited task that was cancelled) is that example's error.
                if getattr(asyncio.current_task(), "cancelling", lambda: 1)() > 0:
                    raise
                return (_row(index, example, began, error=_error_of(error)), [], {})
            scores, failures, slot_keys = [], [], {}
            for slot, evaluator in enumerate(evaluators):
                label = static_keys[slot] if static_keys[slot] is not None else "score"
                try:
                    produced = _scores_of(await settled(_call_evaluator(evaluator, example, output)), label)
                    scores.extend(produced)
                    if static_keys[slot] is None:
                        slot_keys.setdefault(slot, set()).update(entry["key"] for entry in produced)
                except Exception as error:
                    failures.append((slot, label, _message_of(error)))
            return (_row(index, example, began, output, scores, None, []), failures, slot_keys)

    tasks = [asyncio.ensure_future(run_one(index)) for index in range(len(examples))]
    try:
        entries = await asyncio.gather(*tasks)
    except BaseException:
        for task in tasks:
            task.cancel()  # a cancelled call leaves no example running behind it
        raise
    return _result(run_name, started, clock, _finalize_rows(list(entries), static_keys))
