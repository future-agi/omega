"""Host provisioning, URI hand-off and host erase: the real Studio host spawn
(packages/studio-adapter-bridge dist, run by node), a real Postgres with PASSWORD auth, a probe process as the "child".

Fixture-class evidence: real OS processes and a real Postgres, no model, no external network. It needs node, the built
studio-adapter-bridge dist and this venv (psycopg). Run: python test_persistence_backend_host_handoff.py   (PASS/FAIL lines)
"""
from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve()
PYTHON_ROOT = HERE.parents[1]
REPO = HERE.parents[3]
FAILED, SEEN = [], []
KEY = b"host-only-key-for-the-test-0123456789"
EXPECTED = [
    "HANDOFF-CHILD-GETS-ONLY-ITS-URI-FILE-PATH", "HANDOFF-CHILD-ENV-AND-ARGV-HOLD-NO-URI-OR-ADMIN-INPUT",
    "HANDOFF-CHILD-CONNECTS-AS-ITS-OWN-ROLE-NOT-ADMIN", "HANDOFF-GRANDCHILD-HAS-NEITHER-VARIABLE-NOR-URI",
    "HANDOFF-URI-FILE-WAS-0600-AND-IS-REMOVED-AT-EXIT", "HANDOFF-CHILD-ROWS-LAND-IN-ITS-OWN-KEYED-SCHEMA",
    "HANDOFF-TWO-DEPLOYMENTS-GET-DIFFERENT-ROLES", "HANDOFF-NO-ADMIN-FILE-LEAVES-CHILD-ENVIRONMENT-UNCHANGED",
    "HANDOFF-MISSING-KEY-FILE-REFUSES-START-WITHOUT-LEAK", "HOSTERASE-ORG-ERASE-LEAVES-ZERO-TABLES-FOR-THE-SCOPE",
    "HOSTERASE-ROLE-CANNOT-LOG-IN-AFTER-ERASE-REAL-PASSWORD-AUTH", "HOSTERASE-SCHEMA-AND-ROLE-ARE-GONE",
    "HOSTERASE-OTHER-DEPLOYMENT-INTACT", "HOSTERASE-WITHOUT-ADMIN-FILE-IS-A-NO-OP",
]

PROBE = r'''
import json, os, subprocess, sys
sys.path.insert(0, %(root)r)
import psycopg
from omega_bridge import persistence as p
raw = open("/proc/self/environ", "rb").read().decode("utf-8", "replace")
cmd = open("/proc/self/cmdline", "rb").read().decode("utf-8", "replace")
path = os.environ.get("OMEGA_BRIDGE_POSTGRES_URI_PATH")
out = {"environ_names": sorted(e.split("=", 1)[0] for e in raw.split("\0") if "=" in e), "environ": raw, "cmdline": cmd,
       "file_env": path}
if path:
    mode = oct(os.stat(path).st_mode & 0o777)
    uri = open(path).read().strip()
    out["mode"] = mode
    import asyncio
    from langgraph.checkpoint.base import empty_checkpoint
    data = os.environ["OMEGA_BRIDGE_DATA"]
    target = p.configure(os.environ, str(__import__("pathlib").Path(data).resolve()))
    async def seed():
        async with p.open_saver(target, str(__import__("pathlib").Path(data).resolve())) as saver:
            await saver.aput({"configurable": {"thread_id": "t", "checkpoint_ns": ""}}, empty_checkpoint(),
                             {"source": "input", "step": -1, "parents": {}}, {})
    asyncio.run(seed())
    with psycopg.connect(uri) as c:
        out["user"] = c.execute("select current_user").fetchone()[0]
        out["schema"] = p.schema_name(str(__import__("pathlib").Path(data).resolve()))
        out["rows"] = c.execute('select count(*) from "%%s".checkpoints' %% out["schema"]).fetchone()[0]
    grand = subprocess.run([sys.executable, "-I", "-c",
        "import json,os;print(json.dumps({'env': open('/proc/self/environ','rb').read().decode('utf-8','replace'), 'cmd': open('/proc/self/cmdline','rb').read().decode('utf-8','replace')}))"],
        env=dict(os.environ), capture_output=True, text=True)
    out["grand"] = json.loads(grand.stdout)
print("PROBE " + json.dumps(out))
'''

NODE = r'''
import { startBridgeProcess, eraseBridgePostgres } from %(dist)s;
const [action, dataDir, root] = process.argv.slice(2);
const environment = JSON.parse(process.env.HOST_ENV);
const command = { argv: JSON.parse(process.env.PROBE_ARGV), cwd: root, env: [] };
if (action === "erase") {
  console.log("ERASED " + JSON.stringify(await eraseBridgePostgres({ environment, dataDir, cwd: root })));
} else {
  let text = "";
  try {
    const started = await startBridgeProcess({ command, root, dataDir, environment, output: (t) => { text += t; } });
    const exit = await started.exited;
    console.log("EXIT " + JSON.stringify(exit));
    for (const line of text.split("\n")) if (line.startsWith("PROBE ")) console.log(line);
  } catch (error) { console.log("REFUSED " + String(error && error.message)); }
}
'''


def check(name, condition):
    print(("PASS " if condition else "FAIL ") + name, flush=True)
    SEEN.append(name)
    if not condition:
        FAILED.append(name)


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE.with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def node_run(node, script, action, data_dir, root, host_env):
    env = {"PATH": os.environ["PATH"], "HOME": str(root), "HOST_ENV": json.dumps(host_env),
           "PROBE_ARGV": json.dumps([sys.executable, "-I", "-c", PROBE % {"root": str(PYTHON_ROOT)}])}
    done = subprocess.run([node, str(script), action, str(data_dir), str(root)], env=env, capture_output=True, text=True, timeout=180)
    return done.stdout, done.stderr


def probe_of(stdout):
    for line in stdout.splitlines():
        if line.startswith("PROBE "):
            return json.loads(line[len("PROBE "):])
    return None


def main(cluster, node, dist):
    import psycopg
    sys.path.insert(0, str(PYTHON_ROOT))
    from omega_bridge import persistence as p

    with psycopg.connect(cluster.uri(), autocommit=True) as root:
        root.execute("CREATE DATABASE omega_h")
    admin_uri = cluster.uri("omega_h")
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory) / "project"
        (root / "agent").mkdir(parents=True)
        admin_file, key_file = Path(directory) / "admin.uri", Path(directory) / "key"
        for path, text in ((admin_file, admin_uri), (key_file, KEY.decode())):
            fd = os.open(path, os.O_WRONLY | os.O_CREAT, 0o600)
            os.write(fd, text.encode())
            os.close(fd)
        script = Path(directory) / "host.mjs"
        script.write_text(NODE % {"dist": json.dumps(dist)})
        host = {"PATH": os.environ["PATH"], "HOME": str(root), "OMEGA_BRIDGE_POSTGRES_ADMIN_URI_PATH": str(admin_file),
                "OMEGA_BRIDGE_POSTGRES_KEY_PATH": str(key_file), "OMEGA_BRIDGE_POSTGRES_PYTHON": sys.executable}
        data_a, data_b = Path(directory) / "data-a", Path(directory) / "data-b"
        out_a, err_a = node_run(node, script, "start", data_a, root, host)
        a = probe_of(out_a)
        admin_password = urlsplit(admin_uri).password
        check("HANDOFF-CHILD-GETS-ONLY-ITS-URI-FILE-PATH", a is not None and a.get("file_env") is not None
              and not any((n.startswith("OMEGA_BRIDGE_POSTGRES") and n != "OMEGA_BRIDGE_POSTGRES_URI_PATH") or n in ("POSTGRES_URI", "DATABASE_URI", "POSTGRES_URI_FILE") for n in a["environ_names"]))
        child_uri = ""
        if a:
            blob = a["environ"] + a["cmdline"]
            check("HANDOFF-CHILD-ENV-AND-ARGV-HOLD-NO-URI-OR-ADMIN-INPUT",
                  admin_password not in blob and str(admin_file) not in blob and str(key_file) not in blob
                  and "postgresql://" not in blob and KEY.decode() not in blob)
            check("HANDOFF-CHILD-CONNECTS-AS-ITS-OWN-ROLE-NOT-ADMIN",
                  re.fullmatch(r"omega_bridge_r_[0-9a-f]{32}", a.get("user", "")) is not None and a["user"] != "admin")
            grand = a["grand"]
            check("HANDOFF-GRANDCHILD-HAS-NEITHER-VARIABLE-NOR-URI",
                  "POSTGRES_URI" not in grand["env"] and "DATABASE_URI" not in grand["env"] and "postgresql://" not in grand["env"] + grand["cmd"]
                  and admin_password not in grand["env"] + grand["cmd"])
            check("HANDOFF-URI-FILE-WAS-0600-AND-IS-REMOVED-AT-EXIT", a.get("mode") == "0o600" and not os.path.exists(a["file_env"]))
            with psycopg.connect(admin_uri, autocommit=True) as root_connection:
                check("HANDOFF-CHILD-ROWS-LAND-IN-ITS-OWN-KEYED-SCHEMA",
                      a["rows"] == 1 and a["schema"] == p.schema_name(str(data_a.resolve()), KEY)
                      and root_connection.execute("SELECT count(*) FROM pg_namespace WHERE nspname = %s", (a["schema"],)).fetchone()[0] == 1)
        else:
            for name in EXPECTED[1:6]:
                check(name, False)
            print(out_a[-300:], err_a[-300:])
        out_b, _ = node_run(node, script, "start", data_b, root, host)
        b = probe_of(out_b)
        check("HANDOFF-TWO-DEPLOYMENTS-GET-DIFFERENT-ROLES", a is not None and b is not None and a["user"] != b["user"] and a["schema"] != b["schema"])
        plain = {k: v for k, v in host.items() if not k.startswith("OMEGA_BRIDGE_POSTGRES")}
        out_c, _ = node_run(node, script, "start", Path(directory) / "data-c", root, plain)
        c = probe_of(out_c)
        check("HANDOFF-NO-ADMIN-FILE-LEAVES-CHILD-ENVIRONMENT-UNCHANGED", c is not None and c.get("file_env") is None and "OMEGA_BRIDGE_POSTGRES_URI_PATH" not in c["environ_names"])
        no_key = {k: v for k, v in host.items() if k != "OMEGA_BRIDGE_POSTGRES_KEY_PATH"}
        out_d, err_d = node_run(node, script, "start", Path(directory) / "data-d", root, no_key)
        check("HANDOFF-MISSING-KEY-FILE-REFUSES-START-WITHOUT-LEAK", "REFUSED" in out_d and admin_password not in out_d + err_d and "postgresql://" not in out_d + err_d)
        # Host erase of deployment A.
        erased, _ = node_run(node, script, "erase", data_a, root, host)
        with psycopg.connect(admin_uri, autocommit=True) as root_connection:
            tables = root_connection.execute("SELECT count(*) FROM pg_tables WHERE schemaname = %s", (a["schema"],)).fetchone()[0] if a else -1
            schema_gone = a is not None and root_connection.execute("SELECT count(*) FROM pg_namespace WHERE nspname = %s", (a["schema"],)).fetchone()[0] == 0
            role_gone = a is not None and root_connection.execute("SELECT count(*) FROM pg_roles WHERE rolname = %s", (a["user"],)).fetchone()[0] == 0
            b_rows = root_connection.execute(f'SELECT count(*) FROM "{b["schema"]}".checkpoints').fetchone()[0] if b else -1
        check("HOSTERASE-ORG-ERASE-LEAVES-ZERO-TABLES-FOR-THE-SCOPE", "ERASED true" in erased and tables == 0 and schema_gone)
        # The role's old password, over a REAL password login (the cluster is scram for every host line).
        if a:
            probe_uri = f"postgresql://{a['user']}:wrong-password@127.0.0.1:{cluster.port}/omega_h"
            try:
                psycopg.connect(probe_uri, connect_timeout=5).close()
                login = True
            except psycopg.OperationalError:
                login = False
            check("HOSTERASE-ROLE-CANNOT-LOG-IN-AFTER-ERASE-REAL-PASSWORD-AUTH", not login and role_gone)
        else:
            check("HOSTERASE-ROLE-CANNOT-LOG-IN-AFTER-ERASE-REAL-PASSWORD-AUTH", False)
        check("HOSTERASE-SCHEMA-AND-ROLE-ARE-GONE", schema_gone and role_gone)
        check("HOSTERASE-OTHER-DEPLOYMENT-INTACT", b_rows == 1)
        noop, _ = node_run(node, script, "erase", data_b, root, plain)
        with psycopg.connect(admin_uri, autocommit=True) as root_connection:
            still = b is not None and root_connection.execute("SELECT count(*) FROM pg_roles WHERE rolname = %s", (b["user"],)).fetchone()[0] == 1
        check("HOSTERASE-WITHOUT-ADMIN-FILE-IS-A-NO-OP", "ERASED false" in noop and still)
    for name in EXPECTED:
        if name not in SEEN:
            check(name, False)
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.path.insert(0, str(PYTHON_ROOT))
    node = shutil.which("node")
    dist = (REPO / "packages" / "studio-adapter-bridge" / "dist" / "index.js").as_uri()
    if node is None or not (REPO / "packages" / "studio-adapter-bridge" / "dist" / "postgres-host.js").exists():
        print("FAIL HANDOFF-PREREQUISITES node and the built studio-adapter-bridge dist are required")
        sys.exit(1)
    bar = load("test_persistence_backend_isolation_bar")
    with tempfile.TemporaryDirectory() as directory:
        cluster = bar.Cluster(directory)
        try:
            code = main(cluster, node, dist)
        except Exception as error:
            print("FAIL HANDOFF-SUITE-ABORTED " + type(error).__name__ + ": " + str(error)[:300])
            code = 1
            for name in EXPECTED:
                if name not in SEEN:
                    print("FAIL " + name + " (not reached)")
        finally:
            cluster.stop()
    sys.exit(code)
