"""Real Starlette fixture; used only by the cloud ASGI launcher proof."""
import asyncio
from contextlib import asynccontextmanager
import gzip
import os
from pathlib import Path
import sys

from starlette.applications import Starlette
from starlette.responses import JSONResponse, RedirectResponse, Response
from starlette.routing import Route

# Capture before startup to prove controls are removed before user imports, not later.
ENVIRONMENT_AT_IMPORT = sorted(os.environ)
Path("fixture-pid").write_text(str(os.getpid()))


@asynccontextmanager
async def lifespan(app):
    app.state.started = True
    try:
        yield
    finally:
        Path("fixture-stopped").write_text("stopped")


@asynccontextmanager
async def broken_lifespan(app):
    raise RuntimeError("fixture lifespan startup failed")
    yield  # Makes this an async context manager even though startup always fails.


@asynccontextmanager
async def slow_lifespan(app):
    await asyncio.sleep(60)
    yield


async def query(request):
    return Response(
        b"\x00\x80\xffquery:" + request.scope["query_string"],
        status_code=207,
        headers={"x-fixture": "query", "x-client": request.headers.get("x-client", "")},
        media_type="application/octet-stream",
    )


async def echo(request):
    return Response(
        await request.body(),
        headers={"x-method": request.method},
        media_type="application/octet-stream",
    )


async def state(request):
    return JSONResponse({"started": request.app.state.started})


async def redirect(request):
    return RedirectResponse("/query?followed=yes", status_code=302)


async def compressed(request):
    body = gzip.compress(b"opaque gzip bytes\x00\xff", mtime=0)
    return Response(body, headers={"content-encoding": "gzip", "x-compressed-hex": body.hex()})


async def inspect(request):
    return JSONResponse({
        "headers": dict(request.headers),
        "environment": ENVIRONMENT_AT_IMPORT,
        "root_path": request.scope["root_path"],
        "path": request.scope["path"],
        "server": request.scope["server"],
        "pid": os.getpid(),
        "isolated": sys.flags.isolated,
        "bytecode_disabled": sys.dont_write_bytecode,
    })


async def empty(request):
    return Response(status_code=int(request.path_params["status"]))


routes = [
    Route("/query", query),
    Route("/echo", echo, methods=["POST", "PATCH"]),
    Route("/state", state),
    Route("/redirect", redirect),
    Route("/gzip", compressed),
    Route("/inspect", inspect),
    Route("/empty/{status:int}", empty),
]
app = Starlette(routes=routes, lifespan=lifespan)
broken = Starlette(routes=routes, lifespan=broken_lifespan)
slow = Starlette(routes=routes, lifespan=slow_lifespan)

# Additive streaming fixtures. Gates are released by the test, never by a timer.
from starlette.responses import StreamingResponse

STREAMS = {}


def new_stream(request):
    name = request.query_params.get("id", "default")
    entry = {
        "gate": asyncio.Event(), "generated": 0, "sent": 0,
        "disconnected": False, "closed": False, "generator_closed": False,
        "eof": False, "failed": False,
    }
    STREAMS[name] = entry
    return name, entry


class ObservedStream(StreamingResponse):
    def __init__(self, body, name, entry, media_type="application/octet-stream"):
        super().__init__(body, media_type=media_type, headers={"x-stream-id": name})
        self.entry = entry

    async def __call__(self, scope, receive, send):
        async def observed_receive():
            message = await receive()
            if message["type"] == "http.disconnect":
                self.entry["disconnected"] = True
            return message
        try:
            await super().__call__(scope, observed_receive, send)
        finally:
            self.entry["closed"] = True


async def stream_state(request):
    entry = STREAMS.get(request.query_params.get("id", "default"))
    if entry is None:
        return JSONResponse({"exists": False, "pid": os.getpid()})
    if request.query_params.get("release") == "1":
        entry["gate"].set()
    return JSONResponse({
        **{key: value for key, value in entry.items() if key != "gate"},
        "exists": True, "pid": os.getpid(), "released": entry["gate"].is_set(),
    })


async def gated_stream(request):
    name, entry = new_stream(request)
    binary = request.url.path.endswith("/chunks")
    first = b"\x00\xe2" if binary else b"data: first\n\n"
    last = b"\x82\xac\xff\x80\x00" if binary else b"data: last\n\n"

    async def chunks():
        try:
            entry["generated"] += len(first)
            yield first
            entry["sent"] += len(first)
            await entry["gate"].wait()
            entry["generated"] += len(last)
            yield last
            entry["sent"] += len(last)
            entry["eof"] = True
        finally:
            entry["generator_closed"] = True
    return ObservedStream(chunks(), name, entry, "application/octet-stream" if binary else "text/event-stream")


async def fast_stream(request):
    name, entry = new_stream(request)

    async def chunks():
        try:
            while True:
                entry["generated"] += 65536
                yield b"f" * 65536
                entry["sent"] += 65536
                await asyncio.sleep(0)
        finally:
            entry["generator_closed"] = True
    return ObservedStream(chunks(), name, entry)


async def delayed_start(request):
    name, entry = new_stream(request)
    while not entry["gate"].is_set():
        if await request.is_disconnected():
            entry["disconnected"] = True
            entry["closed"] = True
            return Response(status_code=204)
        await asyncio.sleep(0.01)
    entry["eof"] = True
    entry["closed"] = True
    return Response(b"released", headers={"x-stream-id": name})


async def exact_stream(request):
    name, entry = new_stream(request)
    size = int(request.query_params.get("size", "257"))
    chunk_size = int(request.query_params.get("chunk", "7"))

    async def chunks():
        try:
            while entry["generated"] < size:
                count = min(chunk_size, size - entry["generated"])
                entry["generated"] += count
                yield b"\x80" * count
                entry["sent"] += count
            if request.query_params.get("gate") == "1":
                await entry["gate"].wait()
            entry["eof"] = True
        finally:
            entry["generator_closed"] = True
    return ObservedStream(chunks(), name, entry)


async def overflow_stream(request):
    name, entry = new_stream(request)
    size = request.query_params.get("size")
    chunk_size = int(request.query_params.get("chunk", "65536"))

    async def chunks():
        try:
            while size is None or entry["generated"] < int(size):
                count = chunk_size if size is None else min(chunk_size, int(size) - entry["generated"])
                entry["generated"] += count
                yield b"x" * count
                entry["sent"] += count
                await asyncio.sleep(0.01)
            await entry["gate"].wait()
            entry["eof"] = True
        finally:
            entry["generator_closed"] = True
            # Preserve the pre-existing buffered overflow test's cleanup marker.
            Path("overflow-disconnected").write_text("closed")
    return ObservedStream(chunks(), name, entry)


async def broken_stream(request):
    name, entry = new_stream(request)

    async def chunks():
        try:
            yield b"data: first\n\n"
            await entry["gate"].wait()
            entry["failed"] = True
            raise RuntimeError("fixture stream failed after first event")
        finally:
            entry["generator_closed"] = True
    return ObservedStream(chunks(), name, entry, "text/event-stream")


app.routes.extend([
    Route("/sse", gated_stream),
    Route("/chunks", gated_stream),
    Route("/fast-stream", fast_stream),
    Route("/delayed-start", delayed_start, methods=["GET", "POST"]),
    Route("/exact", exact_stream),
    Route("/overflow", overflow_stream),
    Route("/broken-stream", broken_stream),
    Route("/stream-state", stream_state),
])


# Mount-level scanner proof: only synthetic test values supplied in a fixture header.
async def split_secret(request):
    name, entry = new_stream(request)
    secret = request.headers["x-fixture-secret"].encode("utf-8")
    split = int(request.query_params["split"])

    async def chunks():
        try:
            first = b"data: safe\n\n" + secret[:split]
            entry["generated"] += len(first)
            yield first
            entry["sent"] += len(first)
            await entry["gate"].wait()
            last = secret[split:] + b"\n\n"
            entry["generated"] += len(last)
            yield last
            entry["sent"] += len(last)
            # Keep EOF gated so the scanner, not normal completion, closes this request.
            await asyncio.Event().wait()
        finally:
            entry["generator_closed"] = True
    return ObservedStream(chunks(), name, entry, "text/event-stream")


app.routes.append(Route("/split-secret", split_secret))
