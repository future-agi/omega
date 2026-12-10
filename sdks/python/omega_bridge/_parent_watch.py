"""Exit the Python bridge once the Studio worker is gone, even after SIGKILL (worker -> launcher runtimes.js -> here).

Everywhere: exit when this process's parent changes. Linux, under the Omega launcher only: PR_SET_PDEATHSIG for the
launcher, and exit once the launcher's own parent (the worker) is gone. stdin is not read; some starts use /dev/null.
"""
import os
import sys
import threading
import time

_POLL_SECONDS = 1.0


def _identity(pid):
    """(parent pid, start time) of a Linux process, or None once it is gone."""
    try:
        with open("/proc/%d/stat" % pid, "rb") as handle:
            data = handle.read()
        fields = data[data.rindex(b")") + 2:].split()
        return int(fields[1]), fields[19]
    except (OSError, ValueError, IndexError):
        return None


def _is_launcher(pid):
    here = os.path.dirname(os.path.realpath(__file__))
    try:
        with open("/proc/%d/cmdline" % pid, "rb") as handle:
            args = [os.fsdecode(arg) for arg in handle.read().split(b"\0") if arg]
    except OSError:
        return False
    return any(arg.endswith("runtimes.js") and
               os.path.realpath(os.path.join(os.path.dirname(arg), "omega_bridge")) == here for arg in args)


def _leave():
    try:
        sys.stderr.flush()
    finally:
        os._exit(0)


def watch_parent():
    parent = os.getppid()
    launcher = None
    if sys.platform.startswith("linux") and _is_launcher(parent):
        launcher = _identity(parent)
        try:
            import ctypes
            ctypes.CDLL(None, use_errno=True).prctl(1, 9, 0, 0, 0)  # PR_SET_PDEATHSIG, SIGKILL
        except (OSError, AttributeError):
            pass

    def poll():
        while True:
            if os.getppid() != parent or (launcher is not None and _identity(parent) != launcher):
                _leave()
            time.sleep(_POLL_SECONDS)

    threading.Thread(target=poll, name="omega-bridge-parent-watch", daemon=True).start()
