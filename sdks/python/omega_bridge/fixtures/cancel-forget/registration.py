"""Test-only HTTP-header barrier; production handler and asyncio loop are unchanged."""
import runpy
import sys
import time
from http.server import ThreadingHTTPServer
from pathlib import Path

serve = ThreadingHTTPServer.serve_forever


def gated_serve(server):
    handler = server.RequestHandlerClass
    end_headers = handler.end_headers

    def gated_headers(self):
        if self.path == "/omega-bridge/v1/runs":
            signals = Path(".signals")
            signals.mkdir(exist_ok=True)
            (signals / "registered").touch()
            deadline = time.monotonic() + 15
            while not (signals / "registration-release").exists():
                if time.monotonic() > deadline:
                    raise RuntimeError("Synthetic registration barrier timed out")
                time.sleep(0.01)
        end_headers(self)

    handler.end_headers = gated_headers
    return serve(server)


ThreadingHTTPServer.serve_forever = gated_serve
bootstrap = sys.argv[1]
sys.argv = [bootstrap]
runpy.run_path(bootstrap, run_name="__main__")
