import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, parseDeployArgs, type DeployCommandIo } from "./deploy-command.js";

// Synthetic fixtures only; the new seam is localDockerList, so the real docker is never reached.
const local = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({ ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"), localDockerList: local.list }));
const ROWS = [
  { name: "alpha", prefix: "omega-deploy", revision: 2, liveRevision: 2, status: "running", port: 4101, url: "http://127.0.0.1:4101" },
  { name: "beta", prefix: "omega-deploy", revision: 1, liveRevision: null, status: "exited", port: 4102, url: "http://127.0.0.1:4102" }
];
let fetchSpy: { readonly mock: { readonly calls: readonly unknown[] } };
beforeEach(() => { local.list.mockReset(); local.list.mockResolvedValue(ROWS); fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network")); });
afterEach(() => { const calls = fetchSpy.mock.calls.length; vi.restoreAllMocks(); expect(calls).toBe(0); });
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } satisfies DeployCommandIo };
}
async function run(args: readonly string[]) {
  const captured = capture();
  const code = await deployCommand(["list", ...args], captured.io);
  return { code, out: captured.out, err: captured.err };
}
async function seamPresent(): Promise<void> {
  const present = existsSync(new URL("../../agent-server/src/deploy/local-docker-list.ts", import.meta.url));
  expect(present, "localDockerList module").toBe(true);
}

describe("omega deploy list --local-docker", () => {
  it("LLC-01 parses without a control plane or credential, and refuses both targets", async () => {
    await seamPresent();
    expect(parseDeployArgs(["list", "--local-docker"], "/", {})).toMatchObject({ action: "list", target: "local-docker" });
    expect(() => parseDeployArgs(["list", "--local-docker", "--control-plane", "https://example.test"], "/", {})).toThrow(/one target/);
    expect(() => parseDeployArgs(["list"], "/", {})).toThrow(/--local-docker|control-plane/);
  });
  it("LLC-02 prints one row per deployment and exits 0", async () => {
    await seamPresent();
    const result = await run(["--local-docker", "--project", "/synthetic/list"]);
    expect(result.code).toBe(0);
    const text = result.out.join("\n");
    expect(text).toContain("2 deployments");
    expect(text).toMatch(/alpha\s+revision 2 running.*http:\/\/127\.0\.0\.1:4101/);
    expect(text).toMatch(/beta\s+revision 1 exited.*http:\/\/127\.0\.0\.1:4102/);
    expect(local.list).toHaveBeenCalledWith(expect.objectContaining({ projectRoot: "/synthetic/list" }));
  });
  it("LLC-03 with no deployment says so and exits 0", async () => {
    await seamPresent();
    local.list.mockResolvedValue([]);
    const result = await run(["--local-docker"]);
    expect(result.code).toBe(0);
    expect(result.out.join("\n")).toMatch(/No local Docker deployments/);
  });
  it("LLC-04 --json is one object with a deployments array, the rows as listed", async () => {
    await seamPresent();
    const result = await run(["--local-docker", "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out.join("\n"))).toEqual({ deployments: ROWS });
  });
  it("LLC-05 --name, --prefix and --host reach the lister", async () => {
    await seamPresent();
    await run(["--local-docker", "--name", "alpha", "--prefix", "team", "--host"]);
    expect(local.list).toHaveBeenCalledWith(expect.objectContaining({ name: "alpha", prefix: "team", all: true }));
  });
  it("LLC-06 --name with no match exits 1 naming it", async () => {
    await seamPresent();
    local.list.mockResolvedValue([]);
    const result = await run(["--local-docker", "--name", "alpha"]);
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toMatch(/No local Docker deployment named alpha/);
  });
  it("LLC-07 --host is refused outside list --local-docker", async () => {
    await seamPresent();
    expect(() => parseDeployArgs(["status", "--local-docker", "--host"], "/", {})).toThrow(/--host/);
  });
});
