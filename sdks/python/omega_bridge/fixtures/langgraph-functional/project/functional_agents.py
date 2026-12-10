"""Deterministic native Functional API fixtures; no model or network calls."""
from pathlib import Path
from typing import Any

from langgraph.func import entrypoint, task
from langgraph.types import interrupt


@entrypoint()
def echo(value: Any) -> Any:
    return value


@task
def double(value: int) -> int:
    return value * 2


@entrypoint()
def task_results(value: list[int]) -> dict:
    return {"results": [double(item).result() for item in value]}


@entrypoint()
def entry_pause(value: Any) -> dict:
    answer = interrupt({"question": "Approve entry?", "input": value})
    return {"input": value, "answer": answer}


@task
def counted(value: int) -> int:
    # This is a test-local side effect, not an exactly-once application guarantee.
    with Path(__file__).with_name("completed-count").open("a") as counter:
        counter.write("x")
    return value * 2


@task
def approval(value: int) -> Any:
    return interrupt({"question": "Approve task?", "value": value})


@entrypoint()
def task_pause(value: int) -> dict:
    completed = counted(value).result()
    answer = approval(completed).result()
    return {"completed": completed, "answer": answer}


@entrypoint()
def memory(value: int, *, previous: int = None) -> entrypoint.final[dict, int]:
    saved = (previous or 0) + value
    return entrypoint.final(value={"input": value, "previous": previous, "sum": saved}, save=saved)


@entrypoint()
def null_result(value: Any) -> None:
    return None
