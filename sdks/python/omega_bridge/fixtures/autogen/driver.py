"""Cloud-only stdlib runner with stable IDs; kit wrapper success is not test proof."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import unittest

FIXTURE = Path(__file__).resolve().parent
if not sys.flags.isolated or not sys.dont_write_bytecode:
    raise SystemExit("Fixture driver requires -I -B")
if os.getuid() == 0:
    raise SystemExit("Fixture tests must run as a non-root container user")

sys.path.insert(0, str(FIXTURE))
manifest_bytes = (FIXTURE / "TEST-MANIFEST-r1.json").read_bytes()
manifest = json.loads(manifest_bytes)
for item in manifest["files"]:
    path = FIXTURE / item["relativePath"]
    if hashlib.sha256(path.read_bytes()).hexdigest() != item["sha256"]:
        raise SystemExit("Frozen fixture bytes differ: " + item["relativePath"])

output = Path(os.environ["P53_OUTPUT"]).resolve()
output.mkdir(parents=True, exist_ok=True)

# Fail closed on an accidental host-network/root/capability execution. Loopback
# alone carries the real bootstrap HTTP transport; no external socket is opened.
import socket
interfaces = sorted(name for _, name in socket.if_nameindex())
if interfaces != ["lo"]:
    raise SystemExit("Expected Docker --network none (loopback only)")
status = dict(line.split(":", 1) for line in Path("/proc/self/status").read_text().splitlines() if ":" in line)
if int(status["CapEff"].strip(), 16) != 0 or status["NoNewPrivs"].strip() != "1":
    raise SystemExit("Expected dropped capabilities and no-new-privileges")
bridge_hashes = {}
for name, expected in manifest["frozenBridgeHashes"].items():
    source = Path(importlib.util.find_spec("omega_bridge." + name).origin)
    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    bridge_hashes[name] = digest
    if digest != expected:
        raise SystemExit("Frozen P3 bridge bytes differ: " + name)
print("P53_ENV " + json.dumps({"uid": os.getuid(), "interfaces": interfaces,
                               "bridgeHashes": bridge_hashes}, sort_keys=True), flush=True)
installed = Path("/opt/p53-installed.txt").read_text()
(output / "installed.txt").write_text(installed)
print("P53_INSTALLED " + json.dumps(installed.splitlines()), flush=True)

# Import tests without importing the adapter or SDK at collection time.
spec = importlib.util.spec_from_file_location("test_agentchat", FIXTURE / "test_agentchat.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
suite = unittest.defaultTestLoader.loadTestsFromModule(module)


def ids(tests):
    for test in tests:
        if isinstance(test, unittest.TestSuite):
            yield from ids(test)
        else:
            yield test.id()


collected = sorted(ids(suite))
expected_ids = sorted(manifest["expectedRedIds"] + manifest["neighborIds"])
if collected != expected_ids:
    raise SystemExit("Collected IDs do not exactly match frozen manifest")


class Result(unittest.TextTestResult):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.rows = []

    def record(self, test, outcome):
        self.rows.append({"id": test.id(), "outcome": outcome})
        print("P53_TEST " + outcome + " " + test.id(), flush=True)

    def addSuccess(self, test):
        super().addSuccess(test)
        self.record(test, "PASS")

    def addFailure(self, test, err):
        super().addFailure(test, err)
        self.record(test, "FAIL")

    def addError(self, test, err):
        super().addError(test, err)
        self.record(test, "ERROR")

    def addSkip(self, test, reason):
        super().addSkip(test, reason)
        self.record(test, "SKIP")


result = unittest.TextTestRunner(stream=sys.stdout, verbosity=2, resultclass=Result).run(suite)
post_hashes = {item["relativePath"]: hashlib.sha256((FIXTURE / item["relativePath"]).read_bytes()).hexdigest()
               for item in manifest["files"]}
fixture_unchanged = ((FIXTURE / "TEST-MANIFEST-r1.json").read_bytes() == manifest_bytes and
                     all(post_hashes[item["relativePath"]] == item["sha256"] for item in manifest["files"]))
print("P53_POST_HASHES " + json.dumps({"unchanged": fixture_unchanged, "files": post_hashes}, sort_keys=True), flush=True)
mode = os.environ["P53_EXPECTATION"]
if mode not in ("base", "final"):
    raise SystemExit("P53_EXPECTATION must identify base or final")
failed = sorted(row["id"] for row in result.rows if row["outcome"] == "FAIL")
passed = sorted(row["id"] for row in result.rows if row["outcome"] == "PASS")
errors = [row for row in result.rows if row["outcome"] in ("ERROR", "SKIP")]
matched = (fixture_unchanged and not errors and len(result.rows) == len(expected_ids)
           and failed == (sorted(manifest["expectedRedIds"]) if mode == "base" else [])
           and passed == (sorted(manifest["neighborIds"]) if mode == "base" else expected_ids))
report = {"expectation": mode, "expectationMatched": matched,
          "runtimePass": result.wasSuccessful() and matched,
          "testsRun": result.testsRun, "expectedRedCount": len(manifest["expectedRedIds"]),
          "failures": len(result.failures), "errors": len(result.errors),
          "skipped": len(result.skipped), "results": result.rows,
          "fixtureUnchangedAfter": fixture_unchanged, "postHashes": post_hashes,
          "manifestSha256": hashlib.sha256((FIXTURE / "TEST-MANIFEST-r1.json").read_bytes()).hexdigest()}
(output / "results.json").write_text(json.dumps(report, indent=2, sort_keys=True) + "\n")
print("P53_RESULTS " + json.dumps(report, sort_keys=True), flush=True)
# A complete expected RED arm still exits 1; never re-label that as test PASS.
raise SystemExit(0 if report["runtimePass"] else (1 if matched else 2))
