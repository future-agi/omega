import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as server from "@omega/agent-server";
import { deployCommand, deployHelp } from "./deploy-command.js";

vi.mock("@omega/agent-server", async (original) => ({
  ...await original<typeof import("@omega/agent-server")>(), localDockerStatus: vi.fn()
}));
afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); });
const PROJECT = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const FRONT = { state: "running", containerId: "0123456789abcdef".repeat(4), network: "omega-sample-net", generation: 4, targetRevision: 2 };
const SECRET = "synthetic-front-credential-never-print";
function status() {
  return { record: { prefix: "omega", name: "sample", current: 3, revisions: [{ revision: 3, status: "live" }] },
    state: "running", health: { status: 200, body: { status: "ok" } }, url: "http://127.0.0.1:3000" };
}
async function render(value: unknown, json = false) {
  vi.mocked(server.localDockerStatus).mockResolvedValue(value as Awaited<ReturnType<typeof server.localDockerStatus>>);
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand(["status", "--local-docker", "--project", PROJECT, "--name", "sample", ...(json ? ["--json"] : [])], {
    print: (line) => { out.push(line); }, printError: (line) => { err.push(line); }, env: {}
  });
  return { out, err, code };
}
// Status prints one aligned block under the headline; this mock carries no runtime, so it is "unknown".
const ordinaryLines = ["sample: revision 3 running, health 200 ok", "  URL        http://127.0.0.1:3000", "  Runtime    unknown", "  Revisions  r3 live"];
const localHelp = () => deployHelp().split("  --local-docker     ")[1]!.split("  --control-plane    ")[0]!;

describe("managed local front presentation", () => {
  it("local status shows the front and the revision it serves", async () => {
    const result = await render({ ...status(), front: { ...FRONT, accessToken: SECRET } });
    expect(result.code).toBe(0);
    expect(result.err).toEqual([]);
    expect(result.out.filter((line) => line.startsWith("  Front"))).toEqual(["  Front      omega-sample-front, serving revision 2"]);
    expect(result.out.filter((line) => !line.startsWith("  Front"))).toEqual(ordinaryLines);
    expect(result.out.join("\n")).not.toContain(SECRET);
    expect(result.out.join("\n")).not.toContain(FRONT.network);
  });

  it("local status without a front prints no front line", async () => {
    expect(await render(status())).toEqual({ code: 0, err: [], out: ordinaryLines });
  });

  it("help keeps the no zero-downtime guarantee for hosted and ordinary local deployments", () => {
    expect(deployHelp()).toContain("Redeploy/rollback may interrupt service; no zero-downtime guarantee.");
    expect(localHelp()).toMatch(/Ordinary local deployments[^\n]*no zero-downtime guarantee\./);
    expect(localHelp()).toMatch(/without a front[^\n]*no zero-downtime guarantee\./);
  });

  it("help explains the front a same-port managed redeploy goes through: the old revision serves until the new one takes over", () => {
    const help = localHelp().replace(/\s+/g, " ");
    expect(help).not.toContain("A same-port managed redeploy has no front");
    expect(help).toContain("A same-port managed redeploy goes through the deployment's front");
    // Its state volume, the one-time gap, what "port not serving" means and the command that finishes it, and what it refuses.
    expect(help).toContain("<prefix>-<name>-front-state");
    // The one-time gap: the drain (503 for new runs and /health, up to the drain timeout), then refused connections while Docker
    // starts the front, created with its target beforehand (the port release wait: at most about 30 s; up to three retargets with
    // their read-backs and backoff add about 18 s when the target could not be set beforehand).
    expect(help).not.toContain("plus about 3 s");
    expect(help).toContain("new runs and /health get 503 while the old revision drains (up to its drain timeout), then connections are refused " +
      "while Docker starts the front, which was created with its target beforehand: usually under a second, at most about 30 s " +
      "(about 18 s more if its target is set after it starts)");
    expect(help).toContain("the command says the port is not serving and prints the command that finishes it: omega deploy --local-docker --name <name>, " +
      "with the same --prefix if you set one");
    expect(help).toMatch(/Behind a front, a redeploy keeps its port and must be managed: --port with another port and --unmanaged are refused\./);
  });

  it("the deploy reference page explains the front the same way", () => {
    const page = readFileSync(fileURLToPath(new URL("../../../docs/public-docs/reference/cli/deploy.md", import.meta.url)), "utf8").replace(/\s+/g, " ");
    expect(page).not.toContain("A same-port managed redeploy has no front");
    expect(page).not.toContain("plus about 3 s");
    for (const text of ["a small container that owns the port", "<prefix>-<name>-front-state",
      "get 503 while the old revision drains (up to its drain timeout", "Then connections are refused while Docker starts the front: usually under a second, at most about 30 s",
      "the front is created and its target is written onto its state volume",
      "with the same `--prefix`",
      "is not serving", "omega deploy --local-docker --name <name>", "must be managed"]) expect(page).toContain(text);
  });

  it("names the front container (<prefix>-<name>-front), never a container ID, whatever the ID looks like", async () => {
    for (const containerId of ["abcdef012345", FRONT.containerId]) {
      const result = await render({ ...status(), front: { ...FRONT, containerId } });
      expect(result.out).toContain("  Front      omega-sample-front, serving revision 2");
      expect(result.out.join("\n")).not.toContain(containerId.slice(0, 12));
    }
    const prefixed = { ...status(), record: { ...status().record, prefix: "team-a" } };
    expect((await render({ ...prefixed, front: { ...FRONT, network: "team-a-sample-net" } })).out).toContain("  Front      team-a-sample-front, serving revision 2");
  });

  it("a registered credential that has a container ID shape is not printed (the front is named, not its ID)", async () => {
    vi.stubEnv("OMEGA_FRONT_DISPLAY_TOKEN", FRONT.containerId);
    const result = await render({ ...status(), front: FRONT });
    expect(result.code).toBe(0);
    expect(result.out).toContain("  Front      omega-sample-front, serving revision 2");
    expect(result.out.join("\n")).not.toContain("0123456789ab");
  });

  it("ignores an inherited front without reading it", async () => {
    const getter = vi.fn(() => { throw new Error(SECRET); });
    const value = Object.assign(Object.create(Object.defineProperty({}, "front", { get: getter })), status());
    expect(await render(value)).toEqual({ code: 0, err: [], out: ordinaryLines });
    expect(getter).not.toHaveBeenCalled();
  });

  it.each(["containerId", "network", "generation", "targetRevision"] as const)("ignores inherited front field %s", async (key) => {
    const front = { ...FRONT } as Record<string, unknown>;
    delete front[key];
    Object.setPrototypeOf(front, { [key]: FRONT[key] });
    expect(await render({ ...status(), front })).toEqual({ code: 0, err: [], out: ordinaryLines });
  });

  it.each([
    null, undefined, SECRET, [], {},
    { ...FRONT, containerId: SECRET }, { ...FRONT, containerId: `${FRONT.containerId}\n${SECRET}` },
    { ...FRONT, network: null }, { ...FRONT, network: "" }, { ...FRONT, network: "omega-other-net" }, { ...FRONT, network: "foreign" },
    { ...FRONT, generation: -1 }, { ...FRONT, generation: 1.5 }, { ...FRONT, generation: Number.MAX_SAFE_INTEGER },
    { ...FRONT, targetRevision: SECRET }, { ...FRONT, targetRevision: 0 },
    { ...FRONT, targetRevision: Number.POSITIVE_INFINITY }, { ...FRONT, targetRevision: Number.MAX_SAFE_INTEGER + 1 }
  ])("ignores malformed front %# without changing status or echoing raw values", async (front) => {
    expect(await render({ ...status(), front })).toEqual({ code: 0, err: [], out: ordinaryLines });
  });

  it("ignores throwing front accessors without leaking their errors", async () => {
    const getter = vi.fn(() => { throw new Error(SECRET); });
    for (const value of [Object.defineProperty(status(), "front", { get: getter }),
      { ...status(), front: Object.defineProperty({ ...FRONT }, "containerId", { get: getter }) }]) {
      expect(await render(value)).toEqual({ code: 0, err: [], out: ordinaryLines });
    }
    expect(getter).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps status JSON and exit semantics unchanged (unhealthy=%s)", async (unhealthy) => {
    const value = { ...status(), front: FRONT, ...(unhealthy ? { health: null } : {}) };
    const result = await render(value, true);
    // The fields it printed stay as they were, after the two summary fields --json leads with (serving, stop).
    expect(result).toEqual({ code: unhealthy ? 1 : 0, err: [], out: [JSON.stringify({ serving: !unhealthy, stop: null, ...value }, null, 2)] });
  });

  it("does not let a front turn an unhealthy deployment into a success", async () => {
    const result = await render({ ...status(), health: null, front: FRONT });
    expect(result.code).toBe(1);
    expect(result.out).toContain("  Front      omega-sample-front, serving revision 2");
  });

  it.each([
    ["omitted", () => { const { state: _unused, ...front } = FRONT; return front; }],
    ["inherited", () => { const { state: _unused, ...front } = FRONT; return Object.setPrototypeOf(front, { state: "running" }); }],
    ["missing", () => ({ ...FRONT, state: "missing" })],
    ["exited", () => ({ ...FRONT, state: "exited" })],
    ["not a string", () => ({ ...FRONT, state: 42 })]
  ] as const)("a front whose state is %s is reported only as not confirmed running", async (_case, front) => {
    const result = await render({ ...status(), front: front() });
    expect(result.out.filter((line) => line.startsWith("  Front"))).toEqual(["  Front      omega-sample-front, not confirmed running (target revision 2)"]);
    expect(result.out.join("\n")).not.toContain("serving revision");
    expect(result.out.join("\n")).not.toContain("exited");
  });

  it("never reads a front state accessor", async () => {
    const getter = vi.fn(() => "running");
    const result = await render({ ...status(), front: Object.defineProperty({ ...FRONT }, "state", { get: getter, enumerable: true }) });
    expect(result.out).toContain("  Front      omega-sample-front, not confirmed running (target revision 2)");
    expect(getter).not.toHaveBeenCalled();
  });

  it("prints the OOM warning, then URL, runtime, revisions and front in one aligned block", async () => {
    const runtime = { startedAt: "2026-01-02T03:00:00.000Z", uptimeSeconds: 3723, restartCount: 4, image: "example/runtime:current", oomKilled: true };
    expect((await render({ ...status(), runtime, front: FRONT })).out).toEqual([
      "sample: revision 3 running, health 200 ok", "warning: oom-killed",
      "  URL        http://127.0.0.1:3000", "  Runtime    up 1h2m, restarts 4, image example/runtime:current", "  Revisions  r3 live", "  Front      omega-sample-front, serving revision 2"
    ]);
  });
});
