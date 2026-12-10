import socket, os, json
_LOG = os.environ.get("EGRESS_LOG")
def _loop(h):
    h = str(h).strip("[]")
    return h == "localhost" or h == "::1" or h.startswith("127.") or h.startswith("::ffff:127.")
def _log(host, port, verdict):
    try:
        with open(_LOG, "a") as f: f.write(json.dumps({"pid": os.getpid(), "host": str(host), "port": port, "ip": "loopback" if verdict == "allow" else None, "verdict": verdict}) + "\n")
    except Exception: pass
_orig = socket.socket.connect
def connect(self, address):
    if self.family == socket.AF_UNIX: return _orig(self, address)
    host, port = address[0], address[1]
    if not _loop(host):
        _log(host, port, "REFUSED"); raise ConnectionRefusedError(f"egress-guard: refused {host}:{port}")
    _log(host, port, "allow"); return _orig(self, address)
socket.socket.connect = connect
_oc = socket.create_connection
def create_connection(address, *a, **k):
    if not _loop(address[0]):
        _log(address[0], address[1], "REFUSED"); raise ConnectionRefusedError(f"egress-guard: refused {address[0]}:{address[1]}")
    return _oc(address, *a, **k)
socket.create_connection = create_connection
