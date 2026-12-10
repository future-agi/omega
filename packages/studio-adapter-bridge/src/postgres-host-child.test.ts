// The host side of the bridge's Postgres backend: the child identity is host configuration, handed the per-deployment
// URI file only when it differs from the host's, and a provision that raises persistence_public_connect_remains refuses the
// start before anything is spawned or written. One uid cannot prove the two-uid read refusal; the rig command is in langgraph.md.
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BRIDGE_CHILD_GID_VARIABLE, BRIDGE_CHILD_UID_VARIABLE, BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_KEY_PATH_VARIABLE, BRIDGE_POSTGRES_PYTHON_VARIABLE,
  bridgeChildOwner, handUriToChild, provisionBridgePostgres
} from "./postgres-host.js";
import { startBridgeProcess, startBridgeProcessWithSeams } from "./process.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function scratch(): string { const root = mkdtempSync(path.join(tmpdir(), "bridge-pg-host-")); roots.push(root); return root; }
// A private temp directory per test (os.tmpdir() reads TMPDIR at each call), so other test files' URI directories never count here.
let privateTmp = "";
const bridgeDirectories = (): string[] => readdirSync(privateTmp).filter((name) => name.startsWith("omega-bridge-pg-"));
const savedTmp = process.env.TMPDIR;
beforeEach(() => { privateTmp = mkdtempSync(path.join(tmpdir(), "bridge-pg-private-tmp-")); roots.push(privateTmp); process.env.TMPDIR = privateTmp; });
afterEach(() => { if (savedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp; });

describe("CHILD-UID: the child identity is host configuration", () => {
  it("CHILD-UID-HANDS-URI-ONLY-WHEN-IDENTITY-DIFFERS: no ownership change for the host's own identity; two descriptor changes (file, directory) for another", () => {
    const calls: Array<[number, number]> = [];
    const fchown = (_descriptor: number, uid: number, gid: number): void => { calls.push([uid, gid]); };
    const root = scratch(), file = path.join(root, "uri");
    chmodSync(root, 0o700);
    writeFileSync(file, "x", { mode: 0o600 });
    const host = { uid: process.getuid!(), gid: process.getgid!() };
    expect(handUriToChild(root, file, undefined, host, fchown)).toBe(false);
    expect(handUriToChild(root, file, { uid: host.uid, gid: host.gid }, host, fchown)).toBe(false);
    expect(calls).toEqual([]);
    expect(handUriToChild(root, file, { uid: 2001, gid: 2002 }, host, fchown)).toBe(true);
    expect(calls).toEqual([[2001, 2002], [2001, 2002]]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("CHILD-UID-FROM-HOST-ENVIRONMENT-ONLY-AS-WHOLE-NUMBERS: both set, or neither; anything else refuses", () => {
    expect(bridgeChildOwner({})).toBeUndefined();
    expect(bridgeChildOwner({ [BRIDGE_CHILD_UID_VARIABLE]: "2001", [BRIDGE_CHILD_GID_VARIABLE]: "2002" })).toEqual({ uid: 2001, gid: 2002 });
    for (const bad of [{ [BRIDGE_CHILD_UID_VARIABLE]: "2001" }, { [BRIDGE_CHILD_GID_VARIABLE]: "2002" },
      { [BRIDGE_CHILD_UID_VARIABLE]: "-1", [BRIDGE_CHILD_GID_VARIABLE]: "2002" }, { [BRIDGE_CHILD_UID_VARIABLE]: "root", [BRIDGE_CHILD_GID_VARIABLE]: "0" },
      { [BRIDGE_CHILD_UID_VARIABLE]: "2147483648", [BRIDGE_CHILD_GID_VARIABLE]: "0" }]) {
      expect(() => bridgeChildOwner(bad)).toThrow(/both be set to whole numbers/);
    }
  });

  it.skipIf(process.getuid?.() === 0)("CHILD-UID-REACHES-SPAWN: a uid the host may not become is refused by the hand-off start", async () => {
    const root = scratch(), agent = path.join(root, "agent");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(agent);
    // INTENDED-CHANGE: the hand-off start reads the host's status first; a host with no_new_privs is presented through the seam.
    await expect(startBridgeProcessWithSeams({
      command: { argv: [process.execPath, "-e", "setTimeout(()=>{},1000)"], cwd: agent, env: [] }, root, dataDir: path.join(root, "data"), environment: {},
      childOwner: { uid: 2147483646, gid: 2147483646 }, output: () => undefined
    }, { readStatus: () => "NoNewPrivs:\t1\nCapBnd:\tffffffffffffffff\n" })).rejects.toThrow(/bridge data directory refused/);
  });

  it("CHILD-UID-UNSET-IS-UNCHANGED: without it the child runs as the host", async () => {
    const root = scratch(), agent = path.join(root, "agent"), mark = path.join(root, "uid");
    const { mkdirSync, readFileSync } = await import("node:fs");
    mkdirSync(agent);
    const started = await startBridgeProcess({
      command: { argv: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(mark)}, String(process.getuid()))`], cwd: agent, env: [] }, root,
      dataDir: path.join(root, "data"), environment: {}, output: () => undefined
    });
    await started.exited;
    expect(readFileSync(mark, "utf8")).toBe(String(process.getuid?.()));
  });
});

describe("FAIL-CLOSED: persistence_public_connect_remains refuses the start", () => {
  function refusingHelper(root: string): Record<string, string> {
    const helper = path.join(root, "helper.sh"), admin = path.join(root, "admin"), key = path.join(root, "key");
    writeFileSync(helper, "#!/bin/sh\necho '{\"ok\":false,\"verb\":\"provision\",\"code\":\"persistence_public_connect_remains\"}'\nexit 4\n");
    chmodSync(helper, 0o700);
    writeFileSync(admin, "postgresql://admin:SECRET-ADMIN-PASSWORD@127.0.0.1:1/postgres\n", { mode: 0o600 });
    writeFileSync(key, "k".repeat(32), { mode: 0o600 });
    return { [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: admin, [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: key, [BRIDGE_POSTGRES_PYTHON_VARIABLE]: helper, PATH: process.env.PATH ?? "" };
  }

  it("FAILCLOSED-NO-CHILD-NO-URI-FILE-FIXED-CODE: no process starts, no URI directory is left, and the error is the fixed code only", async () => {
    const root = scratch(), agent = path.join(root, "agent"), marker = path.join(root, "spawned");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(agent);
    const before = bridgeDirectories();
    const environment = refusingHelper(root);
    const attempt = startBridgeProcess({
      command: { argv: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`], cwd: agent, env: [] }, root,
      dataDir: path.join(root, "data"), environment, output: () => undefined
    });
    await expect(attempt).rejects.toThrow(/^bridge postgres provision failed: persistence_public_connect_remains$/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(existsSync(marker)).toBe(false);
    expect(bridgeDirectories()).toEqual(before);
    const error = await attempt.catch((caught: unknown) => caught as Error);
    expect(error.message).not.toContain("SECRET-ADMIN-PASSWORD");
    expect(error.message).not.toContain(environment[BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]!);
  });

  it("FAILCLOSED-PROVISION-HANDS-OUT-NO-URI: provisionBridgePostgres rejects and leaves no file", async () => {
    const root = scratch(), before = bridgeDirectories();
    await expect(provisionBridgePostgres({ environment: refusingHelper(root), dataDir: path.join(root, "data"), cwd: root }))
      .rejects.toThrow("persistence_public_connect_remains");
    expect(bridgeDirectories()).toEqual(before);
  });
});
