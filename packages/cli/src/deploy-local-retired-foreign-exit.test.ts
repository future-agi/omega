// R1: a record's retiring entry can be planted (a cloned project carries its record) and name a container that is not this deployment's
// retired boot. The deployer refuses to stop or remove it (reclaimRetiredBoot) with a LocalRetiredContainerForeign, a LiveRevisionUnproven:
// a refusal of a record this machine cannot prove its own, not a failure. Every command that reaches that reclaim before it changes anything
// (a plain deploy and a managed restart here) prints the deployer's fixed text and exits 2, as it does for every LiveRevisionUnproven.
// The deployer is faked at the package boundary; the refusal itself is covered against a planted record in
// agent-server's local-docker-restart-proof.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@omega/agent-server", async (original) => ({
  ...await original<typeof import("@omega/agent-server")>(),
  checkDeployProject: vi.fn(),
  deployLocalDocker: vi.fn(),
  restartLocalDocker: vi.fn(),
  readLocalRecord: vi.fn(() => undefined)
}));
const server = await import("@omega/agent-server");
const { deployCommand } = await import("./deploy-command.js");

const REFUSAL = "The retired boot recorded for revision 2 of demo is not this deployment's own container (its labels do not name this project, deployment and revision), so it was not stopped or removed. If this project's deployment record was copied from elsewhere, remove .omega/deploy/local/demo and deploy again.";
const refusal = () => new server.LocalRetiredContainerForeign(REFUSAL, 2);

async function run(args: readonly string[]) {
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand([...args], { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} });
  return { code, out, err };
}

beforeEach(() => {
  vi.mocked(server.deployLocalDocker).mockReset();
  vi.mocked(server.restartLocalDocker).mockReset();
  vi.mocked(server.checkDeployProject).mockReset().mockReturnValue({
    root: "/project", name: "demo", manifestPath: "/project/omega.agent.json", source: "init",
    entries: [{ id: "agent", kind: "agent", module: "agent.ts" }], thirdPartyDependencies: [],
    build: { systemPackages: [], dockerfileLines: [] }, buildKey: false, stages: []
  } as unknown as ReturnType<typeof server.checkDeployProject>);
});
afterEach(() => { vi.restoreAllMocks(); });

describe("a planted retiring container that is not this deployment's is a refusal: exit 2", () => {
  it("R1-CLI-DEPLOY: omega deploy --local-docker exits 2 with the deployer's text", async () => {
    vi.mocked(server.deployLocalDocker).mockImplementation(async () => { throw refusal(); });
    const result = await run(["--local-docker", "--project", "/project"]);
    expect(result.code).toBe(2);
    expect(result.err.join("\n")).toContain(REFUSAL);
  });

  it("R1-CLI-RESTART: omega deploy restart --local-docker exits 2 with the deployer's text alone", async () => {
    vi.mocked(server.restartLocalDocker).mockImplementation(async () => { throw refusal(); });
    const result = await run(["restart", "--local-docker", "--project", "/project", "--name", "demo", "--yes"]);
    expect(result.code).toBe(2);
    expect(result.err.join("\n")).toBe(REFUSAL);
  });
});
