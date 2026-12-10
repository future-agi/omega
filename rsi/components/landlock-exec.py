#!/usr/bin/env python3
"""Run one command under a Linux Landlock allowlist sandbox (rsi/components/behaviour-sandbox.mjs starts this).

Usage: landlock-exec.py --probe            print the Landlock ABI as JSON and exit
       landlock-exec.py SPEC.json          apply the spec, then exec the command in it

SPEC: {"argv": [...], "cwd": "...", "env": {...}, "read": [paths], "write": [paths],
       "limits": {"cpuSeconds": n, "memoryBytes": n, "processes": n, "fileBytes": n}}

The sandbox is an ALLOWLIST: the process (and every child, which inherits it) can read only `read` and `write` paths, can
write only `write` paths, cannot make hardlinks or moves across directories (REFER is handled and never granted), cannot
connect or bind any TCP port (Landlock) and cannot create any socket but an AF_UNIX stream socket (seccomp: socket(AF_INET), socket(AF_INET6),
UDP, raw and every other domain fail with EPERM), so there is no address and port a remote host could be reached on. The one thing the code can
talk to is a unix socket the harness listens on in the run's own temp dir (the model stub, canary-model-stub.mjs). It cannot signal or connect to
abstract unix sockets outside itself (Landlock scopes, ABI >= 6), and cannot call ptrace, process_vm_readv/writev, pidfd_getfd, unshare, setns,
the mount family, bpf, perf_event_open, io_uring, or clone with a CLONE_NEW* flag (seccomp). Every connect() is trapped (seccomp user notification) and
answered by a supervisor outside the sandbox that connects its own socket to the constant stub path and installs it over the child's fd, or answers
EPERM when the spec has no stubSocket; it never reads the child's sockaddr. It fails closed: any step that cannot be applied exits 71 with a fixed word and no path.
socketpair is gated like socket (a datagram pair would reach any pathname datagram socket through sendto), a syscall number with the x32 bit (x86_64) is refused in every
filter, and every filter is installed only by a process with exactly one thread (prctl filters only the calling thread), else it exits 71 with "threads".
Not covered: other syscalls, side channels.
"""
import ctypes, json, os, platform, resource, struct, sys

EX_UNAVAILABLE = 71
FS = dict(EXECUTE=1 << 0, WRITE_FILE=1 << 1, READ_FILE=1 << 2, READ_DIR=1 << 3, REMOVE_DIR=1 << 4, REMOVE_FILE=1 << 5,
          MAKE_CHAR=1 << 6, MAKE_DIR=1 << 7, MAKE_REG=1 << 8, MAKE_SOCK=1 << 9, MAKE_FIFO=1 << 10, MAKE_BLOCK=1 << 11,
          MAKE_SYM=1 << 12, REFER=1 << 13, TRUNCATE=1 << 14, IOCTL_DEV=1 << 15)
FS_BY_ABI = {1: 13, 2: 14, 3: 15, 4: 15, 5: 16}  # number of fs bits the ABI knows
NET_CONNECT, NET_BIND = 1 << 1, 1 << 0
SCOPE_ABSTRACT, SCOPE_SIGNAL = 1 << 0, 1 << 1
libc = ctypes.CDLL(None, use_errno=True)
SYS = {"x86_64": (444, 445, 446), "aarch64": (444, 445, 446)}.get(platform.machine())


def fail(word):
    sys.stderr.write("sandbox_unavailable: " + word + "\n")
    sys.exit(EX_UNAVAILABLE)


def abi():
    if SYS is None:
        return 0
    v = libc.syscall(SYS[0], ctypes.c_void_p(None), ctypes.c_size_t(0), ctypes.c_uint32(1))
    return v if v > 0 else 0


def fs_mask(version):
    bits = FS_BY_ABI[min(version, 5)]
    return sum(1 << i for i in range(bits))


ARCH = {"x86_64": 0xC000003E, "aarch64": 0xC00000B7}.get(platform.machine())
RET_ALLOW, RET_KILL, RET_USER_NOTIF = 0x7FFF0000, 0, 0x7FC00000
RET_EPERM, RET_ENOSYS = 0x00050000 | 1, 0x00050000 | 38
# Per-architecture syscall numbers (x86_64, aarch64).
NR = {
    "x86_64": dict(socket=41, socketpair=53, connect=42, clone=56, ptrace=101, mount=165, umount2=166, pivot_root=155, unshare=272, setns=308, perf_event_open=298,
                   process_vm_readv=310, process_vm_writev=311, bpf=321, io_uring_setup=425, io_uring_enter=426, io_uring_register=427,
                   open_tree=428, move_mount=429, fsopen=430, fsconfig=431, fsmount=432, fspick=433, clone3=435, pidfd_getfd=438, mount_setattr=442, seccomp=317),
    "aarch64": dict(socket=198, socketpair=199, connect=203, clone=220, ptrace=117, mount=40, umount2=39, pivot_root=41, unshare=97, setns=268, perf_event_open=241,
                    process_vm_readv=270, process_vm_writev=271, bpf=280, io_uring_setup=425, io_uring_enter=426, io_uring_register=427,
                    open_tree=428, move_mount=429, fsopen=430, fsconfig=431, fsmount=432, fspick=433, clone3=435, pidfd_getfd=438, mount_setattr=442, seccomp=277),
}.get(platform.machine())
# Escape syscalls denied with EPERM: ptrace and cross-process memory, fd stealing, namespaces and mounts, bpf and perf, io_uring (IORING_OP_SOCKET
# makes sockets without socket(2), past the socket filter). clone with any CLONE_NEW* flag is denied below; clone3 hides its flags in memory a
# filter cannot read, so it answers ENOSYS and libc falls back to clone.
DENY_EPERM = ("ptrace", "process_vm_readv", "process_vm_writev", "pidfd_getfd", "unshare", "setns", "mount", "umount2", "pivot_root", "fsopen", "fsconfig",
              "fsmount", "fspick", "move_mount", "open_tree", "mount_setattr", "bpf", "perf_event_open", "io_uring_setup", "io_uring_enter", "io_uring_register")
CLONE_NEW_MASK = 0x00020000 | 0x02000000 | 0x04000000 | 0x08000000 | 0x10000000 | 0x20000000 | 0x40000000 | 0x00000080  # NS CGROUP UTS IPC USER PID NET TIME

# x86_64 only: a syscall number with this bit is the x32 ABI. The arch check passes it (the audit arch is still x86_64) and every exact-number
# comparison then misses, so each program refuses any number at or above it right after the arch check. aarch64 has no such ABI.
X32_BIT = 0x40000000 if platform.machine() == "x86_64" else None


def x32_denied(label):
    """Program steps, placed right after the arch check: a syscall number with the x32 bit jumps to `label` (EPERM) before any exact-number test."""
    return [("ld", 0), ("jge", X32_BIT, label, label + "_nr_ok"), ("label", label + "_nr_ok")] if X32_BIT is not None else [("ld", 0)]


def single_thread_or_fail():
    """Fail closed unless this process has exactly ONE thread. prctl(PR_SET_SECCOMP) and the NEW_LISTENER install filter only the calling thread, so a
    thread that already runs would stay unfiltered. Called as the last step before each install, with no import, no library call and nothing else in
    between that could start a thread; any read error, or any count other than one, is a refusal."""
    try:
        count = len(os.listdir("/proc/self/task"))
    except OSError:
        fail("threads")
    if count != 1:
        fail("threads")


def assemble(prog):
    """prog: ("ld", offset) | ("and", mask) | ("ret", value) | ("jeq"|"jset"|"jge", k, label_true, label_false) | ("label", name) -> bytes of struct sock_filter."""
    positions, count = {}, 0
    for item in prog:
        if item[0] == "label":
            positions[item[1]] = count
        else:
            count += 1
    code, index = [], 0
    for item in prog:
        if item[0] == "label":
            continue
        index += 1
        if item[0] == "ld":
            code.append((0x20, 0, 0, item[1]))
        elif item[0] == "and":
            code.append((0x54, 0, 0, item[1]))
        elif item[0] == "ret":
            code.append((0x06, 0, 0, item[1]))
        elif item[0] in ("jeq", "jset", "jge"):
            code.append(({"jeq": 0x15, "jset": 0x45, "jge": 0x35}[item[0]], positions[item[2]] - index, positions[item[3]] - index, item[1]))
    return b"".join(struct.pack("HBBI", c, jt, jf, k) for c, jt, jf, k in code), len(code)


def sock_fprog(prog):
    blob, length = assemble(prog)
    buffer = ctypes.create_string_buffer(blob, len(blob))
    header = ctypes.create_string_buffer(struct.pack("HL", length, ctypes.addressof(buffer)), 16)
    return buffer, header  # keep `buffer` alive while `header` is used


def install_filter(prog):
    if ARCH is None or NR is None:
        fail("seccomp")
    keep, header = sock_fprog(prog)
    single_thread_or_fail()  # immediately before the install: nothing in between can start a thread
    if libc.prctl(ctypes.c_int(22), ctypes.c_ulong(2), ctypes.c_void_p(ctypes.addressof(header)), ctypes.c_ulong(0), ctypes.c_ulong(0)) != 0:  # PR_SET_SECCOMP, FILTER
        fail("seccomp")


def seccomp_deny_escapes():
    prog = [("ld", 4), ("jeq", ARCH, "arch_ok", "kill"), ("label", "kill"), ("ret", RET_KILL), ("label", "arch_ok")] + x32_denied("eperm")
    for name in DENY_EPERM:
        prog.append(("jeq", NR[name], "eperm", "n_" + name))
        prog.append(("label", "n_" + name))
    prog += [("jeq", NR["clone3"], "enosys", "n_clone3"), ("label", "n_clone3"), ("jeq", NR["clone"], "clone", "allow"),
             ("label", "clone"), ("ld", 16), ("jset", CLONE_NEW_MASK, "eperm", "allow"),
             ("label", "eperm"), ("ret", RET_EPERM), ("label", "enosys"), ("ret", RET_ENOSYS), ("label", "allow"), ("ret", RET_ALLOW)]
    install_filter(prog)


def seccomp_stream_sockets_only():
    # Landlock's network rules cover TCP only, so UDP, raw and packet sockets would still leave the host, and a TCP socket would be creatable.
    # BPF on socket(domain, type, protocol) and socketpair(domain, type, protocol, sv) (same first three arguments: a pair of datagram sockets
    # reaches any pathname datagram socket through sendto, so it is gated like socket): only AF_UNIX with SOCK_STREAM is allowed; AF_INET, AF_INET6, every other domain and every other
    # AF_UNIX type (datagram: /dev/log) fail with EPERM; every other syscall is allowed.
    install_filter([
        ("ld", 4), ("jeq", ARCH, "arch_ok", "kill"),
        ("label", "kill"), ("ret", RET_KILL),
        ("label", "arch_ok"), *x32_denied("deny"), ("jeq", NR["socket"], "is_socket", "not_socket"),
        ("label", "not_socket"), ("jeq", NR["socketpair"], "is_socket", "allow"),
        ("label", "is_socket"), ("ld", 16), ("jeq", 1, "type", "deny"),
        ("label", "type"), ("ld", 24), ("and", 0xF), ("jeq", 1, "allow", "deny"),
        ("label", "deny"), ("ret", RET_EPERM),
        ("label", "allow"), ("ret", RET_ALLOW),
    ])


# ---- the unix connect supervisor ------------------------------------------------------------------------------------------------------
# Landlock below ABI 9 does not filter connect() to a PATHNAME unix socket, so every connect() the sandbox makes is trapped (seccomp user
# notification) and answered by a supervisor that runs OUTSIDE the sandbox (forked before any restriction). The supervisor never reads the
# child's sockaddr, so rewriting it after the check cannot redirect anything: it connects ITS OWN non-blocking socket to the one constant stub
# path from the spec and installs that connected socket over the child's fd (SECCOMP_IOCTL_NOTIF_ADDFD, SETFD), then answers 0; with no stub it
# answers EPERM. connect(2) must return 0, and ADDFD_FLAG_SEND would return the new fd number, so the answer is a separate NOTIF_SEND.
# If the supervisor dies, the kernel fails every pending and later connect with ENOSYS (never lets it through).
IOCTL_NOTIF_RECV, IOCTL_NOTIF_SEND, IOCTL_NOTIF_ID_VALID, IOCTL_NOTIF_ADDFD = 0xC0502100, 0xC0182101, 0x40082102, 0x40182103
ADDFD_FLAG_SETFD = 1


def supervise(listener, stub_path):
    import errno, fcntl, select, socket as socket_module
    libc.prctl(4, 0, 0, 0, 0)  # not dumpable
    while True:
        poller = select.poll()
        poller.register(listener, select.POLLIN)
        events = poller.poll()
        if any(flag & select.POLLHUP for _, flag in events) and not any(flag & select.POLLIN for _, flag in events):
            return
        request = bytearray(80)
        try:
            fcntl.ioctl(listener, IOCTL_NOTIF_RECV, request, True)
        except OSError as problem:
            if problem.errno in (errno.EINTR, errno.ENOENT):
                if problem.errno == errno.ENOENT:
                    return
                continue
            return
        ident, _pid, _flags, _nr, _arch, _ip, fd_number = struct.unpack("=QIIiIQQ", bytes(request[:40]))
        error, new_fd = errno.EPERM, None
        if stub_path:
            try:
                link = socket_module.socket(socket_module.AF_UNIX, socket_module.SOCK_STREAM)
                link.setblocking(False)
                link.connect(stub_path)  # the constant stub path, never the child's address
                link.setblocking(True)
                new_fd = link
            except BlockingIOError:
                error = errno.EAGAIN
            except OSError:
                error = errno.ECONNREFUSED
        if new_fd is not None:
            addfd = struct.pack("=QIIII", ident, ADDFD_FLAG_SETFD, new_fd.fileno(), fd_number & 0xFFFFFFFF, 0)
            try:
                fcntl.ioctl(listener, IOCTL_NOTIF_ADDFD, bytearray(addfd), True)
                error = 0
            except OSError:
                error = errno.EBADF
            new_fd.close()
        try:
            fcntl.ioctl(listener, IOCTL_NOTIF_SEND, bytearray(struct.pack("=QqiI", ident, 0, -error if error else 0, 0)), True)
        except OSError:
            pass  # the child was killed meanwhile


def start_connect_supervisor(stub_path, unavailable=False):
    """Fork the supervisor, then trap connect() in this process. Returns once the supervisor answered that it can serve (else fail closed)."""
    if unavailable or SYS is None or ARCH is None:
        fail("unix-connect")
    import errno, fcntl, socket as socket_module
    mine, theirs = socket_module.socketpair(socket_module.AF_UNIX, socket_module.SOCK_STREAM)
    pid = os.fork()
    if pid == 0:
        mine.close()
        try:
            libc.prctl(1, 9, 0, 0, 0)  # PR_SET_PDEATHSIG SIGKILL
            null = os.open(os.devnull, os.O_RDWR)
            for stream in (0, 1, 2):
                os.dup2(null, stream)
            _msg, fds, _f, _a = socket_module.recv_fds(theirs, 1, 1)
            if not fds:
                os._exit(1)
            listener = fds[0]
            probe = bytearray(struct.pack("=QIIII", 0, ADDFD_FLAG_SETFD, 0, 0, 0))  # id 0 never exists: ENOENT means ADDFD is supported
            try:
                fcntl.ioctl(listener, IOCTL_NOTIF_ADDFD, probe, True)
            except OSError as problem:
                if problem.errno != errno.ENOENT:
                    theirs.send(b"F")
                    os._exit(1)
            theirs.send(b"R")
            supervise(listener, stub_path)
        finally:
            os._exit(0)
    theirs.close()
    keep, header = sock_fprog([
        ("ld", 4), ("jeq", ARCH, "arch_ok", "kill"), ("label", "kill"), ("ret", RET_KILL),
        ("label", "arch_ok"), *x32_denied("deny"), ("jeq", NR["connect"], "notif", "allow"),
        ("label", "deny"), ("ret", RET_EPERM),
        ("label", "notif"), ("ret", RET_USER_NOTIF), ("label", "allow"), ("ret", RET_ALLOW)])
    single_thread_or_fail()  # immediately before the install: nothing in between can start a thread
    listener = libc.syscall(NR["seccomp"], ctypes.c_uint(1), ctypes.c_ulong(1 << 3), ctypes.c_void_p(ctypes.addressof(header)))  # SET_MODE_FILTER, NEW_LISTENER
    if listener < 0:
        os.kill(pid, 9)
        fail("unix-connect")
    try:
        socket_module.send_fds(mine, [b"L"], [listener])
        answer = mine.recv(1)
    finally:
        os.close(listener)
        mine.close()
    if answer != b"R":
        fail("unix-connect")


def rule(ruleset_fd, path, access):
    try:
        fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
    except OSError:
        return  # a path that does not exist grants nothing
    try:
        if not os.path.isdir(path):  # a file takes only the file rights
            access &= FS["EXECUTE"] | FS["WRITE_FILE"] | FS["READ_FILE"] | FS["TRUNCATE"] | FS["IOCTL_DEV"]
        attr = struct.pack("=Qi", access, fd)
        buf = ctypes.create_string_buffer(attr, 12)
        if libc.syscall(SYS[1], ctypes.c_int(ruleset_fd), ctypes.c_uint(1), ctypes.c_void_p(ctypes.addressof(buf)), ctypes.c_uint32(0)) != 0:
            fail("rule")
    finally:
        os.close(fd)


def user_task_count():
    """Threads and processes the real user runs now (what RLIMIT_NPROC is compared with)."""
    uid, total = os.getuid(), 0
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            with open("/proc/%s/status" % name, "r", encoding="ascii", errors="replace") as handle:
                text = handle.read()
        except OSError:
            continue
        owner = next((line.split()[1] for line in text.splitlines() if line.startswith("Uid:")), "")
        count = next((line.split()[1] for line in text.splitlines() if line.startswith("Threads:")), "1")
        if owner == str(uid) and count.isdigit():
            total += int(count)
    return total


def main():
    if len(sys.argv) == 2 and sys.argv[1] == "--probe":
        version = abi()
        print(json.dumps({"abi": version, "machine": platform.machine(), "scoped": version >= 6}))
        return
    if len(sys.argv) != 2:
        fail("usage")
    version = abi()
    if version < 1:
        fail("landlock")
    with open(sys.argv[1], "r", encoding="utf-8") as handle:
        spec = json.load(handle)
    user_tasks = user_task_count()
    read = [os.path.realpath(p) for p in spec.get("read", [])]
    write = [os.path.realpath(p) for p in spec.get("write", [])]
    handled_fs = fs_mask(version)
    handled_net = (NET_CONNECT | NET_BIND) if version >= 4 else 0
    scoped = (SCOPE_ABSTRACT | SCOPE_SIGNAL) if version >= 6 else 0
    if version < 4:
        fail("landlock-net")  # a sandbox that cannot deny TCP is not accepted (B2)
    size = 24 if version >= 6 else 16
    attr = struct.pack("QQQ", handled_fs, handled_net, scoped)[:size]
    attr_buf = ctypes.create_string_buffer(attr, size)
    fd = libc.syscall(SYS[0], ctypes.c_void_p(ctypes.addressof(attr_buf)), ctypes.c_size_t(size), ctypes.c_uint32(0))
    if fd < 0:
        fail("ruleset")
    ro = FS["EXECUTE"] | FS["READ_FILE"] | FS["READ_DIR"]
    rw = handled_fs & ~FS["REFER"]
    for path in read:
        rule(fd, path, ro & handled_fs)
    for path in write:
        rule(fd, path, rw)
    if spec.get("connectPorts"):  # the TCP port exception is gone: the model stub is a unix socket
        fail("connectPorts")
    if libc.prctl(38, 1, 0, 0, 0) != 0:  # PR_SET_NO_NEW_PRIVS
        fail("no_new_privs")
    seccomp_deny_escapes()
    seccomp_stream_sockets_only()
    start_connect_supervisor(spec.get("stubSocket"), bool(spec.get("noUnixConnect")))
    if libc.syscall(SYS[2], ctypes.c_int(fd), ctypes.c_uint32(0)) != 0:
        fail("restrict")
    os.close(fd)
    limits = spec.get("limits", {})
    # RLIMIT_NPROC counts every task the user already runs, not only this sandbox's: "processes" is the headroom the sandbox
    # gets above that baseline (counted before the allowlist applies).
    if isinstance(limits.get("processes"), int) and limits["processes"] > 0:
        limits = {**limits, "processes": limits["processes"] + user_tasks}
    for name, key in (("RLIMIT_CPU", "cpuSeconds"), ("RLIMIT_AS", "memoryBytes"), ("RLIMIT_NPROC", "processes"), ("RLIMIT_FSIZE", "fileBytes")):
        if isinstance(limits.get(key), int) and limits[key] > 0:
            hard = limits[key] + 2 if name == "RLIMIT_CPU" else limits[key]  # CPU: SIGXCPU at the soft limit, SIGKILL later
            resource.setrlimit(getattr(resource, name), (limits[key], hard))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    libc.prctl(4, 0, 0, 0, 0)  # PR_SET_DUMPABLE 0: nothing may attach to or read this process's memory
    os.chdir(spec.get("cwd") or "/")
    argv = spec["argv"]
    os.execve(argv[0], argv, {str(k): str(v) for k, v in spec.get("env", {}).items()})


if __name__ == "__main__":
    main()
