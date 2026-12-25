#!/usr/bin/env python3
"""Run one program in a fresh pseudo-terminal and relay it, for tests that type into a TUI as they read it.

Usage: pty_bridge.py <cols> <rows> -- <argv...>

The program gets its own session with the pseudo-terminal as its controlling terminal, sized cols x rows
(TIOCSWINSZ), so it sees a real terminal, not a pipe. Bytes on this process's stdin are written to the
terminal (the keys); every byte the program writes to its terminal is copied to this process's stdout.
Closing stdin, or SIGTERM to this process, ends the program (SIGTERM to its process group, SIGKILL 3 s
later). SIGHUP to this process closes the terminal, as closing its window does, and waits for the program to
end by itself. The program's environment and working directory are this process's own: the caller sets them.
On exit, "EXIT <status>" is written to stderr.
"""
import os
import select
import signal
import struct
import sys
import time

import fcntl
import termios


def stop_child(pid):
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(pid, sig)
        except OSError:
            return
        deadline = time.time() + 3
        while time.time() < deadline:
            try:
                if os.waitpid(pid, os.WNOHANG) != (0, 0):
                    return
            except ChildProcessError:
                return
            time.sleep(0.05)


def main():
    cols, rows = int(sys.argv[1]), int(sys.argv[2])
    if sys.argv[3] != "--":
        sys.exit("usage: pty_bridge.py <cols> <rows> -- <argv...>")
    argv = sys.argv[4:]
    pid, fd = os.forkpty()
    if pid == 0:
        try:
            os.execvp(argv[0], argv)
        finally:
            os._exit(127)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    signal.signal(signal.SIGTERM, lambda *_: (stop_child(pid), sys.exit(143)))
    closing = []
    signal.signal(signal.SIGHUP, lambda *_: closing.append(True))
    inputs = [fd, 0]
    status = None
    while True:
        if closing:
            os.close(fd)
            break
        if status is None:
            try:
                done, st = os.waitpid(pid, os.WNOHANG)
            except ChildProcessError:
                done, st = pid, -1
            if done == pid:
                status = st
        try:
            ready, _, _ = select.select(inputs, [], [], 0.05)
        except InterruptedError:
            continue
        if fd in ready:
            try:
                data = os.read(fd, 65536)
            except OSError:
                data = b""
            if not data:
                break
            os.write(1, data)
        if 0 in ready:
            data = os.read(0, 65536)
            if not data:
                stop_child(pid)
                inputs.remove(0)
            else:
                os.write(fd, data)
        if status is not None and fd not in ready:
            break
    if status is None:
        try:
            _, status = os.waitpid(pid, 0)
        except ChildProcessError:
            status = -1
    sys.stderr.write(f"EXIT {status}\n")
    sys.stderr.flush()


if __name__ == "__main__":
    main()
