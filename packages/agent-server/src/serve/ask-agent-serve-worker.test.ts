import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { getRunTotals, getRunTraceTree, StudioClient } from "@omega/studio-protocol";
import { startAgentServer } from "./agent-server.js";

const entry = `
import { existsSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { agent, createOmega } from "@omega/core";
import { functionModel } from "@omega/core/testing";
const release = new URL("./release", import.meta.url);
const model = functionModel({ id: "worker-fixture", respond: async ({ agent, messages }) => {
  if (agent.id === "vault") return "Worker vault reply.";
  if (agent.id === "archivist") {
    if (messages.some(message => message.role === "tool")) {
      return { content: "Worker reply.", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
    }
    for (let i = 0; !existsSync(release) && i < 500; i++) await setTimeout(20);
    return { content: "", toolCalls: [{ id: "nested-from-worker", name: "ask_agent",
      arguments: { agent: "vault", request: "Check the vault." } }] };
  }
  if (messages.some(message => message.role === "tool")) return "Ask sent.";
  return { content: "", toolCalls: [{ id: "ask-from-worker", name: "ask_agent",
    arguments: { agent: "archivist", request: "Find the record.", wait: "handle" } }] };
} });
export const concierge = agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id, memory: false });
const archivist = agent({ id: "archivist", name: "Archivist", instructions: "Help.", model: model.id, memory: false });
const vault = agent({ id: "vault", name: "Vault", instructions: "Help.", model: model.id, memory: false });
export const app = createOmega({ providers: [model], agents: [concierge, archivist, vault], autoTracing: false });
`;

it("keeps an installed project's worker ask across later evidence, restart and deletion", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-asked-worker-"));
  let server: Awaited<ReturnType<typeof startAgentServer>> | undefined;
  try {
    const source = fileURLToPath(new URL("../../../core/", import.meta.url));
    const core = path.join(root, "node_modules", "@omega", "core");
    await mkdir(core, { recursive: true });
    await cp(path.join(source, "package.json"), path.join(core, "package.json"));
    await cp(path.join(source, "dist"), path.join(core, "dist"), { recursive: true });
    // Resolve dependencies from the built workspace, but load a separate Core module namespace.
    await symlink(path.join(source, "node_modules"), path.join(core, "node_modules"), "dir");
    await writeFile(path.join(root, "entry.mjs"), entry);
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [{ id: "concierge", kind: "agent", module: "./entry.mjs", export: "concierge" }] }));
    const token = "asked-worker-fixture";
    const boot = async () => {
      server = await startAgentServer({ projectPath: root, storePath: path.join(root, "runs.sqlite"), port: 0, token, studio: false,
        env: { HOME: root, PATH: path.dirname(process.execPath), OMEGA_FI_TRACING: "off", OMEGA_TRACE_EXPORT_MODE: "off" } });
      return new StudioClient({ baseUrl: `http://127.0.0.1:${server.port}`, token });
    };
    let client = await boot();
    const thread = await client.createThread({ entryId: "concierge" });
    const parent = await client.sendChatMessage(thread.id, { message: "Send an ask." });
    expect(parent).toMatchObject({ status: "succeeded" });
    const tree = await getRunTraceTree(client, parent.id);
    expect(tree.askedRuns?.[0]).toMatchObject({ toRunId: expect.stringMatching(/^run_/), askCallId: "ask-from-worker" });
    const child = tree.askedRuns![0]!.toRunId!;
    const askedBy = { runId: parent.id, callId: "ask-from-worker", agentId: "concierge", agentName: "Concierge" };
    await expect(client.getRun(child)).resolves.toMatchObject({ status: "running", askedBy });
    await writeFile(path.join(root, "release"), "");
    await expect.poll(async () => (await client.getRun(child)).status).toBe("succeeded");
    const nested = (await getRunTraceTree(client, child)).askedRuns?.[0];
    expect(nested).toMatchObject({ toRunId: expect.stringMatching(/^run_/), askCallId: "nested-from-worker", agentId: "vault" });
    const backlink = { runId: child, callId: "nested-from-worker", agentId: "archivist", agentName: "Archivist" };
    await expect(client.getRun(nested!.toRunId!)).resolves.toMatchObject({ status: "succeeded", askedBy: backlink });
    await server!.close();
    client = await boot();
    await expect(client.getRun(nested!.toRunId!)).resolves.toMatchObject({ status: "succeeded", askedBy: backlink });
    await expect(client.getRun(child)).resolves.toMatchObject({ status: "succeeded", askedBy });
    await expect(getRunTotals(client, child)).resolves.toMatchObject({ modelCalls: 2, tokens: { input: 0, output: 0, total: 0, reportedCalls: 1 } });
    await client.deleteRun(parent.id);
    await expect(client.getRun(child)).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(client.getRun(nested!.toRunId!)).rejects.toMatchObject({ status: 404, code: "not_found" });
  } finally {
    if (server !== undefined) {
      await writeFile(path.join(root, "release"), "");
      await server.close();
    }
    await rm(root, { recursive: true, force: true });
  }
}, 90_000);
