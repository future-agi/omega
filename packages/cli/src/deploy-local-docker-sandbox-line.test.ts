// The Sandbox row omega deploy --local-docker prints when omega.agent.json asks for a docker sandbox, as omega init writes on a
// host where a local sandbox cannot hold network "none": the container has no Docker, so the row says what that means.
// Agents QC step 8 ("`omega deploy --local-docker` on a default `omega init` project prints dense wrapped output and a sandbox
// warning"): the row is one short line, printed only when the project's tools can run a command; the fix is on the docs page
// (RED: deploy-init-summary.test.ts).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@omega/agent-server", async (original) => ({
  ...await original<typeof import("@omega/agent-server")>(),
  checkDeployProject: vi.fn(),
  deployLocalDocker: vi.fn(),
  readLocalRecord: vi.fn(() => undefined)
}));
const server = await import("@omega/agent-server");
const { deployCommand } = await import("./deploy-command.js");
const { DEPLOY_DOCKER_SANDBOX_SHORT_LINE } = await import("./deploy-sandbox-note.js");

let root = "";

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-deploy-sandbox-line-"));
  vi.mocked(server.checkDeployProject).mockReset().mockReturnValue({
    root, name: "demo", manifestPath: path.join(root, "omega.agent.json"), source: "init",
    entries: [{ id: "agent", kind: "agent", module: "agent.ts" }], thirdPartyDependencies: [],
    build: { systemPackages: [], dockerfileLines: [] }, buildKey: false, stages: []
  } as unknown as ReturnType<typeof server.checkDeployProject>);
  vi.mocked(server.deployLocalDocker).mockReset().mockResolvedValue({
    name: "demo", revision: 1, previousRevision: null, url: "http://127.0.0.1:43124", studioUrl: null,
    tokenFile: path.join(root, "token"), container: "omega-deploy-demo-r1", image: "omega-deploy-demo:r1",
    volume: "omega-deploy-demo-data", entries: [{ id: "agent", status: "ready" }],
    bundle: { files: 3, sha256: "b".repeat(64), excluded: [] }
  } as unknown as Awaited<ReturnType<typeof server.deployLocalDocker>>);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function writeSpec(sandbox: unknown): void {
  writeFileSync(path.join(root, "omega.agent.json"), JSON.stringify({ id: "agent", name: "Agent", model: "echo", instructions: "Hi.", sandbox }));
}

/** A tools module whose tool runs a command in the agent's sandbox. */
function writeCommandTool(): void {
  writeFileSync(path.join(root, "tools.ts"), 'export const tools = [{ name: "run_node", async execute(_input, context) { return context.sandbox.run({ command: "node", args: ["--version"] }); } }];\n');
}

async function deployOutput(): Promise<{ readonly code: number; readonly out: string[] }> {
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand(["--local-docker", "--unmanaged", "--project", root],
    { print: (line: string) => { out.push(...line.split("\n")); }, printError: (line: string) => { err.push(line); }, env: {} });
  return { code, out };
}

describe("omega deploy --local-docker names a docker sandbox in its summary", () => {
  it("prints the Sandbox row after the URL row when omega.agent.json asks for a docker sandbox and its tools run a command", async () => {
    writeSpec({ mode: "docker", image: "node:22-bookworm", root: ".omega/workspace", network: "none" });
    writeCommandTool();
    const { code, out } = await deployOutput();
    expect(code).toBe(0);
    const url = out.indexOf("  URL             http://127.0.0.1:43124");
    expect(url).toBeGreaterThan(-1);
    expect(out.filter((line) => line.startsWith("  Sandbox "))).toEqual([DEPLOY_DOCKER_SANDBOX_SHORT_LINE]);
    expect(out.indexOf(DEPLOY_DOCKER_SANDBOX_SHORT_LINE)).toBeGreaterThan(url);
    expect(DEPLOY_DOCKER_SANDBOX_SHORT_LINE).toContain("tool commands are refused");
    expect(DEPLOY_DOCKER_SANDBOX_SHORT_LINE.length).toBeLessThanOrEqual(80);
  });

  it("prints no Sandbox row when the project's tools run no command", async () => {
    writeSpec({ mode: "docker", image: "node:22-bookworm", root: ".omega/workspace", network: "none" });
    const { code, out } = await deployOutput();
    expect(code).toBe(0);
    expect(out.some((line) => line.startsWith("  Sandbox "))).toBe(false);
  });

  it("prints the Sandbox row in a redeploy's short summary too", async () => {
    writeSpec({ mode: "docker", image: "node:22-bookworm", root: ".omega/workspace", network: "none" });
    writeCommandTool();
    const deployed = await vi.mocked(server.deployLocalDocker).getMockImplementation()?.({} as never);
    vi.mocked(server.deployLocalDocker).mockResolvedValue({ ...(deployed as object), revision: 2, previousRevision: 1 } as unknown as Awaited<ReturnType<typeof server.deployLocalDocker>>);
    const { code, out } = await deployOutput();
    expect(code).toBe(0);
    expect(out.some((line) => line.includes("(replaced revision 1)"))).toBe(true);
    expect(out.filter((line) => line.startsWith("  Sandbox "))).toEqual([DEPLOY_DOCKER_SANDBOX_SHORT_LINE]);
  });

  it("prints no Sandbox row for a project served from omega.studio.json, whose entries need not load omega.agent.json", async () => {
    writeSpec({ mode: "docker", image: "node:22-bookworm", root: ".omega/workspace", network: "none" });
    const project = vi.mocked(server.checkDeployProject).getMockImplementation()?.(root) as object;
    vi.mocked(server.checkDeployProject).mockReturnValue({ ...project, source: "manifest" } as unknown as ReturnType<typeof server.checkDeployProject>);
    const { code, out } = await deployOutput();
    expect(code).toBe(0);
    expect(out).toContain("  Entries         agent ready");
    expect(out.some((line) => line.startsWith("  Sandbox "))).toBe(false);
  });

  it("prints no Sandbox row for a local sandbox or a project without omega.agent.json", async () => {
    writeSpec({ mode: "local", root: ".omega/workspace", network: "none" });
    expect((await deployOutput()).out.some((line) => line.startsWith("  Sandbox "))).toBe(false);
    rmSync(path.join(root, "omega.agent.json"));
    expect((await deployOutput()).out.some((line) => line.startsWith("  Sandbox "))).toBe(false);
  });
});
