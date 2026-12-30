// A run that fails leaves one line in the server's log, whichever way it was started: which run, which entry and the command
// that says why. Not the reason, which can hold what a user wrote. A run that ended well or was cancelled leaves none.
// Loopback only.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, expect, it, vi } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
let handle: AgentServerHandle | undefined;
let root = "";
afterEach(async () => {
  vi.restoreAllMocks();
  try {
    await handle?.close();
  } finally {
    if (root !== "") await rm(root, { recursive: true, force: true });
  }
});

it("a failed run is one line in the server's log, without the reason", {
  timeout: 120_000,
}, async () => {
  const parent = path.join(REPO, ".omega", "failed-run-log");
  await mkdir(parent, { recursive: true });
  root = await mkdtemp(path.join(parent, "project-"));
  await writeFile(
    path.join(root, "agent.ts"),
    [
      'import { agent, createOmega, InMemoryTraceSink } from "@omega/core";',
      'export const helper = agent({ id: "helper", name: "Helper", instructions: "Answer briefly.", model: "strict" });',
      'const strict = { id: "strict", supports: ["text"], generate: async (request) => { const said = JSON.stringify(request.messages); if (said.includes("slow")) await new Promise((_, stop) => { const end = () => stop(new Error("stopped")); request.signal?.aborted ? end() : request.signal?.addEventListener("abort", end); }); if (said.includes("private")) throw new Error(`refused: ${said}`); return { content: "fine" }; } };',
      "export const app = createOmega({ providers: [strict], agents: [helper], trace: new InMemoryTraceSink() });",
      "",
    ].join("\n"),
  );
  await writeFile(
    path.join(root, "omega.studio.json"),
    JSON.stringify({
      name: "failed-run-log",
      entries: [{ id: "helper", kind: "agent", module: "./agent.ts", export: "helper" }],
    }),
  );
  const token = mintServeToken();
  handle = await startAgentServer({
    projectPath: root,
    port: 0,
    token,
    storePath: path.join(root, "serve.sqlite"),
    env: { PATH: process.env.PATH ?? "" },
    workerExecArgv: [],
  });
  const log: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    log.push(String(chunk));
    return true;
  });
  const client = new StudioClient({ baseUrl: handle.url, token });
  const run = (input: string) => client.run({ entry: "helper", input });
  expect(await run("hello")).toMatchObject({ status: "succeeded" });
  const slow = await client.run({ entry: "helper", input: "slow" }, { background: true });
  await client.cancel(slow.id);
  await vi.waitFor(async () => {
    expect(await client.getRun(slow.id)).toMatchObject({ status: "cancelled" });
  }, 20_000);
  const failed = await run("a private matter");
  expect(failed).toMatchObject({ status: "failed" });
  expect(log.filter((line) => line.startsWith("omega serve: run "))).toEqual([
    `omega serve: run ${failed.id} of helper failed. To see why: omega runs join ${failed.id} --server <url> --token-file <path>\n`,
  ]);
  expect(log.join("")).not.toContain("private matter");
});
