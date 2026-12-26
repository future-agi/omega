// C-HOST-ENV-REVISION (ledger L06 + L10b; fi-security L10): a session env revision is validated BEFORE it is committed.
// An invalid revision is refused with a typed option-naming error, is never sent to the live worker, never retained,
// and never used by a later restart; the restart uses the last VALID revision. Mixed benign/forbidden patches are
// refused whole (never filtered). Synthetic values only; the fixture reports names and digests.
import { type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { studioProvider } from "../keys/providers.js";
import { StudioSessionKeys } from "../keys/session-keys.js";
import { StudioWorkerHost } from "./host.js";

interface FixtureReport {
  readonly pid: number;
  readonly nodeOptions: string | null;
  readonly envDigests: Readonly<Record<string, string>>;
  readonly events: readonly { readonly name: string; readonly detail?: unknown }[];
}
interface Refusal {
  readonly kind?: unknown;
  readonly code?: unknown;
  readonly option?: unknown;
  readonly stage?: unknown;
  readonly source?: unknown;
  readonly message?: unknown;
}

const fixture = fileURLToPath(new URL("./caller-guard-launch.fixture.mjs", import.meta.url));
const roots: string[] = [];
const hosts: StudioWorkerHost[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-cg-hostenv-")));
  roots.push(root);
  return root;
}
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
function readReport(root: string, pid: number): FixtureReport {
  return JSON.parse(readFileSync(path.join(root, `worker-${pid}.json`), "utf8")) as FixtureReport;
}
function envCalls(report: FixtureReport): string[][] {
  return report.events.filter((event) => event.name === "env").map((event) => [...(event.detail as { readonly names: readonly string[] }).names]);
}
function preload(root: string): { readonly cjs: string; readonly marker: string } {
  const cjs = path.join(root, "marker-preload.cjs");
  const marker = path.join(root, "preload-marker.txt");
  writeFileSync(cjs, `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "preload:" + process.pid + "\\n");\n`);
  return { cjs, marker };
}
async function start(root: string, extra: Readonly<Record<string, string>> = {}): Promise<StudioWorkerHost> {
  const host = await StudioWorkerHost.start({
    target: { kind: "project", path: root }, root, workerEntry: fixture, typescript: { loader: "none", execArgv: [] }, graceMs: 0,
    env: { HOME: root, TMPDIR: root, CALLER_GUARD_REPORT_DIR: root, PROVIDER_KEY: "KI09_FAKE_V0", ...extra }
  });
  hosts.push(host);
  return host;
}
async function refusalOf(promise: Promise<unknown>): Promise<Refusal> {
  try { await promise; } catch (error) { return error as Refusal; }
  throw new Error("expected a typed refusal before commit, but the revision was accepted");
}

describe("C-HOST-ENV-REVISION: validate the complete revision before it is committed", () => {
  it("C-HOST-ENV-REVISION an invalid revision is refused before commit, never sent, and a restart uses the last valid revision", async () => {
    const root = scratch();
    const { cjs, marker } = preload(root);
    const host = await start(root);
    await host.applySessionEnv({ PROVIDER_KEY: "KI09_FAKE_V1" });
    const live = host.info().pid!;
    const sentBefore = envCalls(readReport(root, live));
    const refusal = await refusalOf(host.applySessionEnv({ PROVIDER_KEY: "KI09_FAKE_V2", NODE_OPTIONS: `--no-warnings --require "${cjs}"` }));
    // INTENDED-CHANGE: a revision cannot name NODE_OPTIONS at all, so the refusal is by name (the loader class), not by a value check.
    expect(refusal.kind).toBe("StudioBoundaryRefusal");
    expect(refusal.code).toBe("POLICY_DENIED");
    expect(refusal.option).toBe("NODE_OPTIONS");
    expect(refusal.stage).toBe("env-revision");
    expect(String(refusal.message).includes(cjs), "names the option, never its operand").toBe(false);
    expect(envCalls(readReport(root, live)), "no forbidden revision reaches the live worker").toEqual(sentBefore);
    await host.reload(["entry.mjs"]);
    const restarted = readReport(root, host.info().pid!);
    expect(restarted.envDigests.PROVIDER_KEY).toBe(digest("KI09_FAKE_V1"));
    expect(restarted.nodeOptions).toBeNull();
    expect(existsSync(marker), "the refused preload never evaluates").toBe(false);
  }, 40_000);

  it("C-HOST-ENV-REVISION a valid revision commits once; null removes; concurrent revisions keep the latest valid state", async () => {
    const root = scratch();
    // INTENDED-CHANGE: the safe node option comes from the host's launch environment, not from a session revision.
    const host = await start(root, { KI09_FAKE_REMOVE_ME: "KI09_FAKE_PRESENT", NODE_OPTIONS: "--max-old-space-size=96" });
    await Promise.all([
      host.applySessionEnv({ PROVIDER_KEY: "KI09_FAKE_A" }),
      host.applySessionEnv({ PROVIDER_KEY: "KI09_FAKE_B", KI09_FAKE_REMOVE_ME: null })
    ]);
    await host.reload(["entry.mjs"]);
    const restarted = readReport(root, host.info().pid!);
    expect(restarted.envDigests.PROVIDER_KEY).toBe(digest("KI09_FAKE_B"));
    expect(Object.hasOwn(restarted.envDigests, "KI09_FAKE_REMOVE_ME")).toBe(false);
    expect(restarted.nodeOptions).toBe("--max-old-space-size=96");
  }, 40_000);

  it("tells the worker, and every one started later, which keys were forgotten again", async () => {
    const root = scratch();
    const host = await start(root, { OPENAI_API_KEY: "KI09_FAKE_SHELL" });
    const keys = new StudioSessionKeys({ env: { OPENAI_API_KEY: "KI09_FAKE_SHELL" }, apply: (values, options) => host.applySessionEnv(values, options) });
    const last = () => readReport(root, host.info().pid!).events.filter((event) => event.name === "env").at(-1)?.detail;
    const given = { names: ["OPENAI_API_KEY"] }, forgotten = { ...given, forgotten: ["OPENAI_API_KEY"] };
    for (const sent of [given, forgotten, given]) {
      if (sent === forgotten) await keys.forget(studioProvider("openai")!);
      else await keys.give(studioProvider("openai")!, "KI09_FAKE_TYPED");
      expect(last()).toEqual(sent);
      await host.reload(["entry.mjs"]);
      expect(last()).toEqual(sent);
    }
  }, 40_000);

  it("C-HOST-ENV-REVISION a mixed benign/forbidden patch is refused whole, not filtered, with or without a current worker", async () => {
    const root = scratch();
    const { cjs, marker } = preload(root);
    const hold = path.join(root, "hold");
    const host = await start(root, { CALLER_GUARD_HOLD: hold });
    const mixed = { PROVIDER_KEY: "KI09_FAKE_MIXED", NODE_OPTIONS: `--max-old-space-size=64 -r "${cjs}"` };
    // With a current worker.
    const live = await refusalOf(host.applySessionEnv(mixed));
    expect(live.code).toBe("POLICY_DENIED");
    expect(live.option).toBe("NODE_OPTIONS");
    // Without one: the crash restart is held before ready, so the host has no Current while the revision is asked.
    writeFileSync(hold, "");
    const first = host.info().pid!;
    process.kill(first, "SIGKILL");
    const deadline = Date.now() + 15_000;
    let held: FixtureReport | undefined;
    while (held === undefined) {
      if (Date.now() > deadline) throw new Error("timed out waiting for the held crash restart");
      await new Promise((resolve) => setTimeout(resolve, 20));
      held = readdirSync(root).filter((name) => /^worker-\d+\.json$/.test(name)).map((name) => JSON.parse(readFileSync(path.join(root, name), "utf8")) as FixtureReport)
        .find((item) => item.pid !== first && item.events.some((event) => event.name === "holding"));
    }
    expect(host.info().pid, "no current worker while the restart is pending").toBeNull();
    const pending = await refusalOf(host.applySessionEnv(mixed));
    expect(pending.code).toBe("POLICY_DENIED");
    expect(pending.option).toBe("NODE_OPTIONS");
    rmSync(hold, { force: true });
    while (host.info().state !== "ready") {
      if (Date.now() > deadline + 15_000) throw new Error("timed out waiting for the restart to become ready");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await host.reload(["entry.mjs"]);
    const restarted = readReport(root, host.info().pid!);
    expect(restarted.envDigests.PROVIDER_KEY, "the benign half of a refused patch is not kept either").toBe(digest("KI09_FAKE_V0"));
    expect(existsSync(marker)).toBe(false);
  }, 40_000);

  it("C-HOST-ENV-REVISION a clean override cannot hide a forbidden inherited value; managed and Node code-loading names are refused", async () => {
    const spawn = await import("./spawn.js");
    const validate = Reflect.get(spawn, "validateStudioSessionEnvRevision") as ((candidate: unknown) => void) | undefined;
    expect(typeof validate, "the host's precommit gate").toBe("function");
    const refused = (candidate: unknown): Refusal => { try { validate!(candidate); } catch (error) { return error as Refusal; } throw new Error("accepted"); };
    const masked = refused({ inherited: { NODE_OPTIONS: "--import=x" }, patch: { OPENAI_API_KEY: "KI09_FAKE" }, effective: { NODE_OPTIONS: "" } });
    expect(masked.code).toBe("STARTUP_PRELOAD_FORBIDDEN");
    expect(masked.source).toBe("process.NODE_OPTIONS");
    // INTENDED-CHANGE: a revision that names NODE_OPTIONS, even to blank it, is refused by name.
    const named = refused({ inherited: { NODE_OPTIONS: "--import=x" }, patch: { NODE_OPTIONS: "" }, effective: { NODE_OPTIONS: "" } });
    expect(named.code).toBe("POLICY_DENIED");
    expect(named.option).toBe("NODE_OPTIONS");
    for (const name of ["OMEGA_MANAGED_BEARER", "OMEGA_MANAGED_ACCOUNT_BEARER", "OMEGA_MANAGED_NEW_SLOT", "NODE_PATH", "NODE_REPL_EXTERNAL_MODULE", "NODE_COMPILE_CACHE"]) {
      const refusal = refused({ inherited: {}, patch: { [name]: "KI09_FAKE" }, effective: { [name]: "KI09_FAKE" } });
      expect(refusal.kind, name).toBe("StudioBoundaryRefusal");
      expect(refusal.option, name).toBe(name);
    }
    expect(() => validate!({ inherited: {}, patch: { OPENAI_API_KEY: "KI09_FAKE", GONE: null }, effective: { OPENAI_API_KEY: "KI09_FAKE" } })).not.toThrow();
  });
});
