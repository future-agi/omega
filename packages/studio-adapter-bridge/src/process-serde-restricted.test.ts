// The host tells every bridge child whether checkpointer.serde runs restricted (no pickle_fallback, serde modules inside the project) with
// OMEGA_BRIDGE_SERDE_RESTRICTED, exactly "0" or "1". Restricted is the default: the unsafe forms need OMEGA_BRIDGE_SERDE_SINGLE_TENANT=1 in
// the HOST configuration (never project env, command env or a request), and a hand-off child (Layout H) or the platform marker stays
// restricted even then. Seams only; no root needed.
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ChildProcess } from "node:child_process";
import * as proc from "./process.js";

const NAME = "OMEGA_BRIDGE_SERDE_RESTRICTED";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const SENTINEL = new Error("sentinel-spawn");
const start = (options: unknown, seams: Record<string, unknown>): Promise<unknown> =>
  ((proc as unknown as Record<string, unknown>).startBridgeProcessWithSeams as (o: unknown, s: unknown) => Promise<unknown>)(options, seams);

async function environmentOf(extra: Record<string, unknown>, hostConfiguration?: Record<string, string>): Promise<Record<string, string>> {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bridge-serde-")));
  chmodSync(root, 0o755);
  roots.push(root);
  const agent = path.join(root, "agent");
  mkdirSync(agent);
  let seen: Record<string, string> = {};
  const { command, ...rest } = extra as { command?: object } & Record<string, unknown>;
  const failure = await start({
    root, dataDir: path.join(root, ".omega", "bridge", "process"), environment: {}, output: () => undefined,
    ...(hostConfiguration === undefined ? {} : { hostConfiguration }), ...rest,
    command: { argv: [process.execPath, "-e", "0"], cwd: agent, env: [], ...(command ?? {}) }
  }, {
    prepareChildDataDirs: () => undefined, readStatus: () => "NoNewPrivs:\t1\nCapBnd:\t0000000000000000\n", access: () => undefined, log: () => undefined,
    spawn: (_program: string, _args: string[], options: { env: Record<string, string> }): ChildProcess => { seen = { ...options.env }; throw SENTINEL; }
  }).then(() => undefined, (error: unknown) => error);
  if (failure !== SENTINEL) throw failure;
  void EventEmitter;
  return seen;
}

const SINGLE = "OMEGA_BRIDGE_SERDE_SINGLE_TENANT";
const own = { uid: process.getuid!(), gid: process.getgid!() };

describe("SERDE-RESTRICTED-FLAG: the host decides, the child reads", () => {
  it("SERDE-UNSAFE-NEEDS-SINGLE-TENANT: with no host setting the child is told to run restricted", async () => {
    expect((await environmentOf({}))[NAME]).toBe("1");
    expect((await environmentOf({}, {}))[NAME]).toBe("1");
    expect((await environmentOf({ childOwner: own }))[NAME]).toBe("1");
  });

  it("the single-tenant host setting, and only the value 1, turns the restriction off", async () => {
    expect((await environmentOf({}, { [SINGLE]: "1" }))[NAME]).toBe("0");
    for (const value of ["0", "true", "yes", "", " 1"]) expect((await environmentOf({}, { [SINGLE]: value }))[NAME], value).toBe("1");
  });

  it("SERDE-SINGLE-TENANT-FROM-HOST-ONLY: the name in the project's environment, command env or a request has no effect", async () => {
    expect((await environmentOf({ environment: { [SINGLE]: "1" } }))[NAME]).toBe("1");
    expect((await environmentOf({ environment: { [SINGLE]: "1", [NAME]: "0" } }, {}))[NAME]).toBe("1");
  });

  it("SERDE-SINGLE-TENANT-LAYOUT-H-STILL-RESTRICTED: a hand-off child, or the platform marker, stays restricted with the host setting", async () => {
    expect((await environmentOf({ childOwner: { uid: 2001, gid: 2002 } }, { [SINGLE]: "1" }))[NAME]).toBe("1");
    expect((await environmentOf({}, { [SINGLE]: "1", OMEGA_BRIDGE_PLATFORM_PROVISIONED: "1" }))[NAME]).toBe("1");
    expect((await environmentOf({ childOwner: own }, { [SINGLE]: "1" }))[NAME]).toBe("0");
  });

  it("a hand-off child and the hosted platform marker are told to run restricted without the setting too", async () => {
    expect((await environmentOf({ childOwner: { uid: 2001, gid: 2002 } }))[NAME]).toBe("1");
    expect((await environmentOf({}, { OMEGA_BRIDGE_PLATFORM_PROVISIONED: "1" }))[NAME]).toBe("1");
  });

  it("a project cannot set the flag: the name is refused in command.env, and a value in the worker environment is not passed on", async () => {
    // The command's env names are the project's own: a name that starts with OMEGA_ is refused before anything starts.
    await expect(environmentOf({ command: { env: [NAME] }, environment: { [NAME]: "0" } })).rejects.toThrow(/OMEGA/);
    await expect(environmentOf({ command: { env: [SINGLE] }, environment: { [SINGLE]: "1" } }, {})).rejects.toThrow(/OMEGA/);
    const seen = await environmentOf({ environment: { [NAME]: "0", [SINGLE]: "1" } });
    expect(seen[NAME]).toBe("1");
    expect(Object.hasOwn(seen, SINGLE)).toBe(false);
  });

  it("bridgeEnvironment always carries exactly 0 or 1", () => {
    const build = (restricted?: boolean) => (proc as unknown as { bridgeEnvironment: (...a: unknown[]) => Record<string, string> }).bridgeEnvironment(
      { argv: ["x"], cwd: "/", env: [NAME] }, { [NAME]: "0" }, { port: 1, token: "t" }, "/data", undefined, ...(restricted === undefined ? [] : [restricted]));
    expect(build(true)[NAME]).toBe("1");
    expect(build(false)[NAME]).toBe("0");
    expect(build()[NAME]).toBe("1");
  });
});
