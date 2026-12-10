"""The platform CLI contract of provision_cli: real Postgres (pgserver, scram), the real CLI as a subprocess.

Run: python test_persistence_backend_platform_cli.py     (fixture-class evidence: local userspace Postgres, no live provider)
Verbs `provision` and `erase`, the admin and key PATHS from the environment only, exactly one JSON object on stdout, fixed exit
codes (0 ok, 2 usage, 3 config, 4 persistence_public_connect_remains, 5 database_unreachable, 6 erase_incomplete, 7 provision_failed),
and never a URI, password, host or path on any stream.
"""
from __future__ import annotations

import importlib.util
import json
import os
import stat
import subprocess
import sys
import tempfile
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
PYTHON_ROOT = HERE.parent
FAILED = []
SEEN = []
ADMIN_ENV, KEY_ENV = "OMEGA_BRIDGE_POSTGRES_ADMIN_URI_PATH", "OMEGA_BRIDGE_POSTGRES_KEY_PATH"
KEY = b"platform-cli-hmac-key-0123456789abcdef"
EXPECTED = (
    "PCLI-JSON-SHAPES", "PCLI-NO-VALUES-ON-ANY-STREAM", "PCLI-IDEMPOTENT-PROVISION", "PCLI-IDEMPOTENT-ERASE", "PCLI-ERASE-UNKNOWN-IS-OK",
    "PCLI-REFUSES-SYMLINK-OR-BAD-MODE", "PCLI-OWNER-CHOWN-ONLY-WHEN-DIFFERENT", "PCLI-EXIT-2-USAGE", "PCLI-EXIT-3-CONFIG",
    "PCLI-EXIT-4-PUBLIC-CONNECT", "PCLI-EXIT-5-DATABASE-UNREACHABLE", "PCLI-EXIT-6-ERASE-INCOMPLETE", "PCLI-EXIT-7-PROVISION-FAILED",
    "PCLI-PATHS-FROM-ENVIRONMENT-ONLY", "PCLI-URI-OUT-IS-0600-IN-A-0700-DIR",
    "URIFILE-SYMLINK-SWAP-DOES-NOT-CHOWN-TARGET", "URIFILE-HARDLINK-NOT-WRITTEN-THROUGH", "URIDIR-EXISTING-BAD-MODE-OR-OWNER-REFUSED", "URIDIR-SYMLINK-REFUSED",
)


def check(name, condition):
    print(("PASS " if condition else "FAIL ") + name, flush=True)
    SEEN.append(name)
    if not condition:
        FAILED.append(name)


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / (name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run(args, environment, cwd=None):
    env = {"PATH": os.environ["PATH"], **environment}
    done = subprocess.run([sys.executable, "-I", "-B", str(HERE / "provision_cli.py"), *args], env=env, capture_output=True, text=True, timeout=120, cwd=cwd)
    return done.returncode, done.stdout, done.stderr


def one_json(stdout):
    lines = [line for line in stdout.splitlines() if line.strip()]
    try:
        return json.loads(lines[0]) if len(lines) == 1 else None
    except ValueError:
        return None


def secret_file(directory, name, text, mode=0o600):
    path = Path(directory) / name
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    os.write(fd, text.encode())
    os.close(fd)
    os.chmod(path, mode)
    return path


def main(cluster):
    import psycopg
    sys.path.insert(0, str(PYTHON_ROOT))
    from omega_bridge import persistence as p

    with psycopg.connect(cluster.uri(), autocommit=True) as root:
        root.execute("CREATE DATABASE omega_cli")
    admin_uri = cluster.uri("omega_cli")
    sentinel_password = cluster.password
    with tempfile.TemporaryDirectory() as directory:
        admin = secret_file(directory, "admin.uri", admin_uri)
        key = secret_file(directory, "key", KEY.decode())
        env = {ADMIN_ENV: str(admin), KEY_ENV: str(key)}
        out_dir = Path(directory) / "out"
        uri_out = out_dir / "a" / "uri"
        streams = []

        def cli(args, environment=env):
            result = run(args, environment)
            streams.append(result[1] + result[2])
            return result

        # provision: shapes, idempotence, the child URI file.
        code1, out1, err1 = cli(["provision", "--deployment", "dep-a", "--uri-out", str(uri_out)])
        first = one_json(out1)
        check("PCLI-JSON-SHAPES", code1 == 0 and first is not None and set(first) == {"ok", "verb", "schema", "role", "created", "rotated"}
              and first["ok"] is True and first["verb"] == "provision" and isinstance(first["created"], bool) and isinstance(first["rotated"], bool))
        mode = stat.S_IMODE(os.stat(uri_out).st_mode) if uri_out.exists() else None
        check("PCLI-URI-OUT-IS-0600-IN-A-0700-DIR", mode == 0o600 and stat.S_IMODE(os.stat(uri_out.parent).st_mode) == 0o700)
        code2, out2, _ = cli(["provision", "--deployment", "dep-a", "--uri-out", str(uri_out)])
        second = one_json(out2)
        check("PCLI-IDEMPOTENT-PROVISION", code2 == 0 and second is not None and first is not None and first["created"] is True and first["rotated"] is False
              and second["created"] is False and second["rotated"] is True and second["role"] == first["role"] and second["schema"] == first["schema"])
        # erase: existed, idempotent, unknown.
        code3, out3, _ = cli(["erase", "--deployment", "dep-a"])
        erased = one_json(out3)
        code4, out4, _ = cli(["erase", "--deployment", "dep-a"])
        again = one_json(out4)
        check("PCLI-IDEMPOTENT-ERASE", code3 == 0 and erased == {"ok": True, "verb": "erase", "existed": True} and code4 == 0 and again == {"ok": True, "verb": "erase", "existed": False})
        code5, out5, _ = cli(["erase", "--deployment", "never-provisioned"])
        check("PCLI-ERASE-UNKNOWN-IS-OK", code5 == 0 and one_json(out5) == {"ok": True, "verb": "erase", "existed": False})
        # exit 2: usage, fixed code, no argparse text.
        code6, out6, err6 = cli(["provision", "--uri-out", str(uri_out)])
        check("PCLI-EXIT-2-USAGE", code6 == 2 and one_json(out6) is not None and one_json(out6).get("code") == "usage" and "usage:" not in out6 + err6)
        # exit 3: missing, symlinked, wrong-mode, oversize inputs.
        link = Path(directory) / "admin-link"
        link.symlink_to(admin)
        bad_mode = secret_file(directory, "bad-mode", admin_uri, 0o644)
        oversize = secret_file(directory, "oversize", "x" * 4097)
        key_big = secret_file(directory, "key-big", "k" * 1025)
        cases = [({KEY_ENV: str(key)}, "missing-admin"), ({ADMIN_ENV: str(admin)}, "missing-key"),
                 ({ADMIN_ENV: str(link), KEY_ENV: str(key)}, "symlink"), ({ADMIN_ENV: str(bad_mode), KEY_ENV: str(key)}, "mode"),
                 ({ADMIN_ENV: str(oversize), KEY_ENV: str(key)}, "oversize"), ({ADMIN_ENV: str(admin), KEY_ENV: str(key_big)}, "key-oversize")]
        results = [cli(["erase", "--deployment", "dep-a"], environment) for environment, _ in cases]
        check("PCLI-REFUSES-SYMLINK-OR-BAD-MODE", all(r[0] == 3 and (one_json(r[1]) or {}).get("code") == "config" for r in results))
        check("PCLI-EXIT-3-CONFIG", all(r[0] == 3 for r in results) and len(results) == 6)
        argv_paths = run(["erase", "--deployment", "dep-a", "--admin-file", str(admin)], env)
        check("PCLI-PATHS-FROM-ENVIRONMENT-ONLY", argv_paths[0] == 2)
        # exit 5: a database nobody listens on.
        dead = secret_file(directory, "dead.uri", "postgresql://admin:%s@127.0.0.1:1/postgres" % sentinel_password)
        code7, out7, _ = cli(["erase", "--deployment", "dep-a"], {ADMIN_ENV: str(dead), KEY_ENV: str(key)})
        check("PCLI-EXIT-5-DATABASE-UNREACHABLE", code7 == 5 and (one_json(out7) or {}).get("code") == "database_unreachable")
        # exits 4, 6, 7: in-process with the persistence calls replaced (a real failed revoke cannot be provoked from outside).
        cli_module = load("provision_cli")
        def in_process(args, **patches):
            old = dict(os.environ)
            os.environ.update(env)
            try:
                with mock.patch.multiple(cli_module.persistence, **patches), mock.patch("sys.stdout", new_callable=__import__("io").StringIO) as captured:
                    code = cli_module.main(args)
                return code, captured.getvalue()
            finally:
                os.environ.clear(); os.environ.update(old)
        code, out = in_process(["provision", "--deployment", "dep-x", "--uri-out", str(out_dir / "x" / "uri")],
                               provision_deployment=mock.Mock(side_effect=p.PersistenceConfigError("persistence_public_connect_remains")))
        check("PCLI-EXIT-4-PUBLIC-CONNECT", code == 4 and one_json(out) == {"ok": False, "verb": "provision", "code": "persistence_public_connect_remains"})
        async def failing_erase(*a, **k):
            raise p.PersistenceConfigError("persistence_backend_unavailable host=%s" % sentinel_password)
        code, out = in_process(["erase", "--deployment", "dep-x"], erase_provisioned=failing_erase)
        check("PCLI-EXIT-6-ERASE-INCOMPLETE", code == 6 and one_json(out) == {"ok": False, "verb": "erase", "code": "erase_incomplete"} and sentinel_password not in out)
        code, out = in_process(["provision", "--deployment", "dep-y", "--uri-out", str(out_dir / "y" / "uri")], provision_deployment=mock.Mock(side_effect=RuntimeError(sentinel_password)))
        check("PCLI-EXIT-7-PROVISION-FAILED", code == 7 and one_json(out) == {"ok": False, "verb": "provision", "code": "provision_failed"} and sentinel_password not in out)
        # owner: ownership moves only when the identity differs, and only through descriptors (never a chown by path).
        here = (os.getuid(), os.getgid())
        target_uri = p.resolve_postgres_target({"POSTGRES_URI": "postgresql://role-x:pw-x@127.0.0.1:1/db"})
        def owned_write(owner, name):
            fchown_calls, path_calls = [], []
            real_fchown = os.fchown
            def recording_fchown(descriptor, uid, gid):
                fchown_calls.append((uid, gid))
            with mock.patch.object(os, "fchown", side_effect=recording_fchown), mock.patch.object(os, "chown", side_effect=lambda *a, **k: path_calls.append(a)), \
                 mock.patch.object(os, "lchown", side_effect=lambda *a, **k: path_calls.append(a)):
                destination = Path(directory) / name
                destination.mkdir(mode=0o700, exist_ok=True)
                p.write_uri_file(destination / "uri", target_uri, owner=owner)
            return fchown_calls, path_calls
        same_f, same_p = owned_write(here, "owner-same")
        other_f, other_p = owned_write((here[0] + 1, here[1] + 1), "owner-other")
        check("PCLI-OWNER-CHOWN-ONLY-WHEN-DIFFERENT", same_f == [] and same_p == [] and other_p == [] and len(other_f) == 2 and all(c == (here[0] + 1, here[1] + 1) for c in other_f))
        # URIFILE: a symlink or hardlink at the final name is replaced by a new file, never followed or written through.
        sentinel = Path(directory) / "sentinel"
        sentinel.write_text("SENTINEL-BYTES")
        os.chmod(sentinel, 0o640)
        before = (sentinel.stat().st_mode, sentinel.stat().st_uid, sentinel.read_bytes())
        swap_dir = Path(directory) / "swap"
        swap_dir.mkdir(mode=0o700)
        (swap_dir / "uri").symlink_to(sentinel)
        code_s, out_s, _ = cli(["provision", "--deployment", "dep-s", "--uri-out", str(swap_dir / "uri")])
        uri_stat = os.lstat(swap_dir / "uri")
        pre_ok = code_s == 0 and stat.S_ISREG(uri_stat.st_mode) and (sentinel.stat().st_mode, sentinel.stat().st_uid, sentinel.read_bytes()) == before
        # A swap DURING the ownership step: the symlink appears at the final name when fchown runs; the sentinel must stay untouched.
        mid_dir = Path(directory) / "mid"
        mid_dir.mkdir(mode=0o700)
        chowned = []
        def swap_then_record(descriptor, uid, gid):
            chowned.append((uid, gid))
            try:
                os.unlink(mid_dir / "uri")
            except FileNotFoundError:
                pass
            os.symlink(sentinel, mid_dir / "uri")
        with mock.patch.object(os, "fchown", side_effect=swap_then_record), mock.patch.object(os, "chown", side_effect=AssertionError("path chown")), mock.patch.object(os, "lchown", side_effect=AssertionError("path lchown")):
            try:
                p.write_uri_file(mid_dir / "uri", target_uri, owner=(here[0] + 1, here[1] + 1))
            except AssertionError:
                chowned.append("PATH-CHOWN")
            except Exception:
                pass
        mid_ok = "PATH-CHOWN" not in chowned and (sentinel.stat().st_mode, sentinel.stat().st_uid, sentinel.read_bytes()) == before
        check("URIFILE-SYMLINK-SWAP-DOES-NOT-CHOWN-TARGET", pre_ok and mid_ok)
        hard_dir = Path(directory) / "hard"
        hard_dir.mkdir(mode=0o700)
        os.link(sentinel, hard_dir / "uri")
        inode_before = os.stat(hard_dir / "uri").st_ino
        code_h, _, _ = cli(["provision", "--deployment", "dep-h", "--uri-out", str(hard_dir / "uri")])
        after = os.stat(hard_dir / "uri")
        check("URIFILE-HARDLINK-NOT-WRITTEN-THROUGH", code_h == 0 and sentinel.read_bytes() == b"SENTINEL-BYTES" and after.st_ino != inode_before and after.st_nlink == 1
              and stat.S_IMODE(after.st_mode) == 0o600)
        # URIDIR: an existing directory with group/other bits, or a foreign owner, or a symlink, is refused with exit 3 and no value.
        loose = Path(directory) / "loose"
        loose.mkdir(mode=0o750)
        os.chmod(loose, 0o750)
        code_l, out_l, _ = cli(["provision", "--deployment", "dep-l", "--uri-out", str(loose / "uri")])
        strict = Path(directory) / "strict"
        strict.mkdir(mode=0o700)
        with mock.patch.object(os, "geteuid", return_value=os.geteuid() + 1):
            try:
                p.write_uri_file(strict / "uri", target_uri)
                foreign_refused = False
            except p.PersistenceConfigError:
                foreign_refused = True
        check("URIDIR-EXISTING-BAD-MODE-OR-OWNER-REFUSED", code_l == 3 and (one_json(out_l) or {}).get("code") == "config" and foreign_refused and not (loose / "uri").exists()
              and not (strict / "uri").exists())
        real_dir = Path(directory) / "real"
        real_dir.mkdir(mode=0o700)
        link_dir = Path(directory) / "linkdir"
        link_dir.symlink_to(real_dir)
        code_k, out_k, _ = cli(["provision", "--deployment", "dep-k", "--uri-out", str(link_dir / "uri")])
        check("URIDIR-SYMLINK-REFUSED", code_k == 3 and (one_json(out_k) or {}).get("code") == "config" and not (real_dir / "uri").exists())
        # nothing sensitive on any stream of any run above.
        blob = "\n".join(streams)
        check("PCLI-NO-VALUES-ON-ANY-STREAM", sentinel_password not in blob and "127.0.0.1" not in blob and "postgresql://" not in blob and str(admin) not in blob
              and str(directory) not in blob and KEY.decode() not in blob)
    for name in EXPECTED:
        if name not in SEEN:
            check(name, False)
    return 1 if FAILED else 0


if __name__ == "__main__":
    bar = load("test_persistence_backend_isolation_bar")
    with tempfile.TemporaryDirectory() as directory:
        cluster = bar.Cluster(directory)
        try:
            code = main(cluster)
        except Exception as error:  # noqa: BLE001
            print("FAIL PCLI-SUITE-ABORTED " + type(error).__name__ + ": " + str(error)[:300])
            code = 1
            for name in EXPECTED:
                if name not in SEEN:
                    print("FAIL " + name + " (not reached)")
        finally:
            cluster.stop()
    sys.exit(code)
