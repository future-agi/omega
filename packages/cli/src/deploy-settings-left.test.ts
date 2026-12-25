// `omega deploy` through the CLI, Docker and the control plane mocked: a key is given, the address set for it in the shell is not.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@omega/agent-server", async (original) => ({
  ...(await original<typeof import("@omega/agent-server")>()),
  deployLocalDocker: vi.fn(),
  readLocalRecord: vi.fn(() => undefined),
}));
const server = await import("@omega/agent-server");
const { deployCommand } = await import("./deploy-command.js");

const env = {
  OPENAI_API_KEY: "synthetic key 01",
  OPENAI_BASE_URL: "https://gateway.example/v1",
};
const LINE =
  "set here, not given to the deployment: OPENAI_BASE_URL (without OPENAI_BASE_URL, OPENAI_API_KEY goes to api.openai.com). To give one: --env NAME=value, or --secret NAME";
const dirs: string[] = [];
let root = "";
beforeEach(() => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-deploy-settings-")));
  dirs.push(dir);
  root = path.join(dir, "project");
  mkdirSync(root);
  writeFileSync(
    path.join(root, "langgraph.json"),
    JSON.stringify({ graphs: { agent: "./agent.mjs:graph" } }),
  );
  writeFileSync(path.join(root, "agent.mjs"), "export const graph = {};\n");
  vi.mocked(server.deployLocalDocker)
    .mockReset()
    .mockRejectedValue(new server.LocalDeployError("stopped here"));
  vi.mocked(server.readLocalRecord).mockReset().mockReturnValue(undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function said(target: readonly string[], ...more: readonly string[]): Promise<string[]> {
  const err: string[] = [];
  await deployCommand([...target, "--project", root, "--name", "demo", ...more], {
    print: () => undefined,
    printError: (line: string) => {
      err.push(...line.split("\n"));
    },
    env,
  });
  return err.filter((line) => line.startsWith("set here, not given"));
}

it("a local deploy says which address its key goes without", async () => {
  expect(await said(["--local-docker"], "--secret", "OPENAI_API_KEY")).toEqual([LINE]);
  expect(vi.mocked(server.deployLocalDocker)).toHaveBeenCalledTimes(1);
});

it("says nothing when the address is given, or no key is", async () => {
  const address = `OPENAI_BASE_URL=${env.OPENAI_BASE_URL}`;
  expect(await said(["--local-docker"], "--secret", "OPENAI_API_KEY", "--env", address)).toEqual(
    [],
  );
  expect(await said(["--local-docker"])).toEqual([]);
});

it("counts an address that was set with env set, unless this deploy drops it", async () => {
  vi.mocked(server.readLocalRecord).mockReturnValue({
    current: 1,
    revisions: [
      {
        revision: 1,
        environment: { env: { OPENAI_BASE_URL: "https://set.example" }, secrets: [] },
        envSetSettings: ["OPENAI_BASE_URL"],
      },
    ],
  } as unknown as ReturnType<typeof server.readLocalRecord>);
  const key = ["--secret", "OPENAI_API_KEY"];
  expect(await said(["--local-docker"], ...key)).toEqual([]);
  expect(await said(["--local-docker"], ...key, "--reset-settings", "--yes")).toEqual([LINE]);
});

it("a deploy to a control plane says it before the first request", async () => {
  const asked = vi.fn(async () => new Response("{}", { status: 500 }));
  vi.stubGlobal("fetch", asked);
  const token = path.join(path.dirname(root), "cp.token");
  writeFileSync(token, "synthetic-token", { mode: 0o600 });
  const plane = ["--control-plane", "https://deploy.example", "--token-file", token];
  expect(await said(plane, "--secret", "OPENAI_API_KEY")).toEqual([LINE]);
  vi.unstubAllGlobals();
});
