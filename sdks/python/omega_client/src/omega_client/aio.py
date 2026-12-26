"""An asyncio client for a deployed Omega agent.

``async_connect`` wraps the synchronous client from ``omega_client.connect``.
Every public method of the client and its resources becomes an ``async def``
with the same name, arguments, result and ``RemoteAgentError``; the blocking
call runs in a worker thread through ``asyncio.to_thread``. Resources added to
the synchronous client are covered without changes here.

Cancelling the awaiting task raises ``CancelledError`` at once. The worker
thread still finishes the call it is in, in the background, and its result is
discarded. ``runs.wait`` and ``runs.join`` have no client timeout, so a cancelled
one keeps its worker thread until the run settles. Nothing is retried. A cancelled stream read closes the stream.

``on_run_created`` may be an ``async def``: the client awaits it on the event
loop, and the call goes on after it finished. An error it raises ends the call
with ``RemoteAgentError`` code ``callback_failed`` (see the synchronous client).
"""
import asyncio
import collections.abc
import functools
import inspect

from . import _DEFAULT_TIMEOUT, EventStream, _telemetry, connect, get_sync_client
from .fleet import (
    AsyncFleetClient,
    AsyncFleetEventStream,
    FleetAgent,
    FleetApproval,
    FleetApprovalDecision,
    FleetAuthError,
    FleetBudget,
    FleetBudgetCap,
    FleetBudgetError,
    FleetConflictError,
    FleetControlResult,
    FleetDeleteResult,
    FleetError,
    FleetForkResult,
    FleetLogEntry,
    FleetNotFoundError,
    FleetRateLimitError,
    FleetRun,
    FleetRunMessage,
    FleetSchedule,
    FleetScheduleRun,
    FleetScheduleRunResult,
    FleetServerError,
    FleetStreamEvent,
    FleetTrigger,
    FleetTriggerReceipt,
    FleetTriggerRotateResult,
    FleetValidationError,
)
from .sandbox import AsyncSandbox, AsyncSandboxFiles, SandboxError, SandboxImage, VolumeMount

_END = object()


class AsyncEventStream:
    """Async iterator over a stream's ``StreamPart(event, data, id)`` frames (they also read as ``{event, id, data}``).

    Close it when stopping early: ``await stream.aclose()``, or
    ``async with contextlib.aclosing(stream)``. Dropping the last reference
    also closes it. ``run`` and ``last_event_id`` read through to the stream.
    """

    def __init__(self, stream):
        self._stream, self._frames, self._done = stream, None, False

    run = property(lambda self: self._stream.run)
    last_event_id = property(lambda self: self._stream.last_event_id)

    def __aiter__(self):
        # Like the synchronous stream, a second iteration is refused.
        self._frames = iter(self._stream)
        return self

    async def __anext__(self):
        if self._done:
            raise StopAsyncIteration
        if self._frames is None:
            self._frames = iter(self._stream)
        try:
            frame = await asyncio.to_thread(next, self._frames, _END)
        except BaseException:
            # Includes cancellation: closing ends the worker's blocked read.
            self.close()
            raise
        if frame is _END:
            self.close()
            raise StopAsyncIteration
        return frame

    def close(self):
        # Never re-enter a frame read that a cancelled worker may still hold.
        self._done = True
        self._stream.close()

    async def aclose(self):
        self.close()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_exc):
        self.close()

    def __del__(self):
        stream = self.__dict__.get("_stream")
        if stream is not None:
            stream.close()


def _on_loop(callback, loop):
    """A plain callable for the synchronous client, which calls it in the worker thread: an async callback runs on the
    event loop (so it can use the caller's loop-bound objects) and the worker waits for it. A plain callback is called as is."""
    async def finish(awaitable):
        return await awaitable

    def call(*args, **kwargs):
        result = callback(*args, **kwargs)
        if inspect.isawaitable(result):
            return asyncio.run_coroutine_threadsafe(finish(result), loop).result()
        return result
    return call


class _StreamCall(collections.abc.Coroutine):
    """What ``stream`` and ``join_stream`` return: an async iterator that opens lazily, and still awaitable.

    ``async for part in client.runs.stream(...)`` is langgraph-sdk's form: the call sends nothing until the first part is
    read. ``stream = await client.runs.stream(...)`` also works and gives the ``AsyncEventStream`` once the call has been
    made. The call is made once, however it is used. ``async with`` and ``aclose`` close the stream.
    """

    def __init__(self, method, args, kwargs):
        self._call, self._stream = (method, args, kwargs), None
        self._lock = None

    async def _open(self):
        if self._lock is None:
            self._lock = asyncio.Lock()
        async with self._lock:
            if self._stream is None:
                method, args, kwargs = self._call
                if callable(kwargs.get("on_run_created")):
                    kwargs = {**kwargs, "on_run_created": _on_loop(kwargs["on_run_created"], asyncio.get_running_loop())}
                result = await asyncio.to_thread(method, *args, **kwargs)
                self._stream = AsyncEventStream(result) if isinstance(result, EventStream) else result
        return self._stream

    # A coroutine in kind, so asyncio.run and create_task take it; the work starts when it is first driven.
    _driven = None

    def _coroutine(self):
        if self._driven is None:
            self._driven = self._open()
        return self._driven

    def __await__(self):
        return self._open().__await__()

    def send(self, value):
        return self._coroutine().send(value)

    def throw(self, *args):
        return self._coroutine().throw(*args)

    def close(self):
        if self._driven is not None:
            self._driven.close()

    def __aiter__(self):
        return self

    async def __anext__(self):
        return await (await self._open()).__anext__()

    async def __aenter__(self):
        return await self._open()

    async def __aexit__(self, *_exc):
        await self.aclose()

    async def aclose(self):
        if self._stream is not None:
            await self._stream.aclose()


_STREAM_METHODS = ("stream", "join_stream")


def _pages(method):
    """``async for run in client.runs.iterate(...)``: each page is read in the worker thread, one ``next`` at a time."""
    @functools.wraps(method)
    async def iterate(*args, **kwargs):
        runs = await asyncio.to_thread(method, *args, **kwargs)
        while True:
            run = await asyncio.to_thread(next, runs, _END)
            if run is _END:
                return
            yield run
    return iterate


def _awaitable(method):
    if method.__name__ == "iterate":
        return _pages(method)
    if method.__name__ in _STREAM_METHODS:
        @functools.wraps(method)
        def stream_call(*args, **kwargs):
            return _StreamCall(method, args, kwargs)
        return stream_call

    @functools.wraps(method)
    async def call(*args, **kwargs):
        if callable(kwargs.get("on_run_created")):
            kwargs["on_run_created"] = _on_loop(kwargs["on_run_created"], asyncio.get_running_loop())
        result = await asyncio.to_thread(method, *args, **kwargs)
        return AsyncEventStream(result) if isinstance(result, EventStream) else result
    return call


class _Proxy:
    def __init__(self, target):
        self._target = target

    def __getattr__(self, name):
        if name.startswith("_"):
            raise AttributeError(name)
        value = getattr(self._target, name)
        if callable(value):
            return _awaitable(value)
        if hasattr(value, "__dict__"):
            return _Proxy(value)  # A resource, such as threads or runs.
        return value


class AsyncClient(_Proxy):
    """The deployment client for asyncio code: ``AsyncClient(omega_client.connect(...))``.

    It has the synchronous client's resources (``threads``, ``runs``,
    ``assistants``, ``interrupts``, ``store``, ``datasets``) and ``info``, ``entries`` and
    ``request``; await every call. Stream methods return an ``AsyncEventStream``.
    ``datasets.add_rows`` takes the same ``idempotency_key`` and returns the same batch result as the synchronous method.
    This includes ``runs.get_breakpoints`` and ``runs.set_breakpoints``, and
    ``interrupt_before``/``interrupt_after`` on ``runs.create``, ``runs.wait``
    and ``runs.stream``. The proxy preserves their signatures and validation;
    invalid breakpoint options raise ``ValueError`` when awaited, before dispatch.
    ``command={"resume": value}`` (with ``update`` and ``goto`` too) on those three methods is forwarded the same way;
    a refused command raises ``RemoteAgentError`` when awaited, before dispatch.

    ``await client.aclose()`` or ``async with`` closes the wrapped client.
    """

    def __init__(self, target):
        super().__init__(target)
        try:
            target._sdk_client_kind = "async"
        except Exception:
            pass
        _telemetry.track_init(
            "async",
            has_custom_headers=bool(getattr(target, "_headers", None)),
            has_connect_timeout=getattr(target, "connect_timeout", None) is not None,
        )

    @property
    def fleet(self) -> AsyncFleetClient:
        """Ubiquitous async Omega Fleet client bound to this client's URL, bearer token, timeout, and headers."""
        cached = self.__dict__.get("_fleet")
        if cached is None:
            cached = AsyncFleetClient(
                url=self._target.url,
                api_key=self._target._token,
                timeout=None if self._target.timeout is _DEFAULT_TIMEOUT else self._target.timeout,
                headers=self._target._headers,
            )
            self.__dict__["_fleet"] = cached
        return cached

    async def aclose(self):
        self._target.close()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_exc):
        await self.aclose()


def async_connect(url, token, *, timeout=_DEFAULT_TIMEOUT, headers=None, connect_timeout=None):
    """Return an ``AsyncClient``; like ``connect``, this sends no request."""
    return AsyncClient(connect(url, token, timeout=timeout, headers=headers, connect_timeout=connect_timeout))


def get_client(*, url=None, api_key=None, headers=None, timeout=_DEFAULT_TIMEOUT, connect_timeout=None) -> AsyncClient:
    """Return the same asyncio facade; url and api_key default as in get_sync_client (OMEGA_URL, OMEGA_API_KEY)."""
    return AsyncClient(get_sync_client(url=url, api_key=api_key, headers=headers, timeout=timeout, connect_timeout=connect_timeout))
