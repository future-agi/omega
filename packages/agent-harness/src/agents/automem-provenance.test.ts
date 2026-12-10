import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonObject } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { MemoryScopeStore, memoryScopePaths, resolveMemoryOptions } from "./memory.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function workspace() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-provenance-"))); dirs.push(root); return root;
}
const call = (id: string, name: string, args: JsonObject) => ({ id, name, arguments: args });
async function saved(root: string, content: string) {
  const records = JSON.parse(await readFile(memoryScopePaths(root, "default").records, "utf8")).records;
  return records.find((note: { content: string }) => note.content === content)?.metadata.omegaAgents;
}
async function mcp(root: string) {
  const state = path.join(root, "records.json"), log = path.join(root, "records-log.jsonl");
  await writeFile(state, JSON.stringify({ records: { a1: "violet widgets" } }));
  return { servers: [{ name: "records", command: process.execPath,
    args: [fileURLToPath(new URL("./fixtures/mcp-records-server.mjs", import.meta.url)), state, log], readOnlyTools: ["lookup"] }] };
}

describe("memory provenance before a write", () => {
  it("keeps an earlier response's workspace read distinct from external content", async () => {
    const root = await workspace(); await writeFile(path.join(root, "input.txt"), "violet widgets");
    const content = "The workspace uses violet widgets.";
    const provider = scriptedModel({ turns: [
      { toolCalls: [call("read", "file_read", { path: "input.txt" })] },
      { toolCalls: [call("remember", "memory_remember", { content })] }, "done"
    ] });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true });
    try { expect((await handle.run({ task: "Inspect and remember.", sessionId: "reader" })).status).toBe("completed"); }
    finally { await handle.close(); }
    expect(await saved(root, content)).toMatchObject({ turn: 1, turnTools: ["file_read"], contentSources: ["workspace-file"], externalContentInTurn: false });
  });

  it("keeps an earlier response's MCP result as external exposure", async () => {
    const root = await workspace(), content = "The service uses violet widgets.";
    const provider = scriptedModel({ turns: [
      { toolCalls: [call("lookup", "mcp_records_lookup", { id: "a1" })] },
      { toolCalls: [call("remember", "memory_remember", { content })] }, "done"
    ] });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, mcp: await mcp(root), approval: () => true });
    try { expect((await handle.run({ task: "Inspect and remember.", sessionId: "reader" })).status).toBe("completed"); }
    finally { await handle.close(); }
    expect(await saved(root, content)).toMatchObject({ turn: 1, turnTools: ["mcp_records_lookup"], contentSources: ["external"], externalContentInTurn: true });
  });

  for (const source of ["external", "workspace-file", "none"] as const) {
    it(`propagates ${source} provenance from automatically recalled notes`, async () => {
      const root = await workspace(), content = "Violet widgets are used during verification.";
      const memory = resolveMemoryOptions({ scope: "default", auto: true })!;
      const store = await MemoryScopeStore.open(root, memory, "seed");
      await store.rememberNote("The project uses violet widgets.", [], "seed", undefined, undefined, true,
        { turn: 0, writingTool: "memory_remember", turnTools: [], contentSources: [source], externalContentInTurn: source === "external" });
      const provider = scriptedModel({ turns: [{ toolCalls: [call("remember", "memory_remember", { content })] }, "done"] });
      const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true });
      try { expect((await handle.run({ task: "Remember the violet widgets check.", sessionId: "reader" })).status).toBe("completed"); }
      finally { await handle.close(); }
      expect(provider.requests[0]!.messages.some((message) => String(message.content).includes("The project uses violet widgets."))).toBe(true);
      expect(await saved(root, content)).toMatchObject({ contentSources: [source], externalContentInTurn: source === "external" });
    });
  }

  it("leaves a pure user-input note without external or workspace exposure", async () => {
    const root = await workspace(), content = "My preferred project color is violet.";
    const provider = scriptedModel({ turns: [{ toolCalls: [call("remember", "memory_remember", { content })] }, "done"] });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true });
    try { expect((await handle.run({ task: content, sessionId: "writer" })).status).toBe("completed"); }
    finally { await handle.close(); }
    expect(await saved(root, content)).toMatchObject({ turnTools: [], contentSources: ["none"], externalContentInTurn: false });
  });

  it("includes tool results restored from an earlier session invocation", async () => {
    const root = await workspace(), content = "The continued session uses violet widgets.";
    await writeFile(path.join(root, "input.txt"), "violet widgets");
    const first = await createOmegaAgent({ workspaceRoot: root, provider: scriptedModel({ turns: [
      { toolCalls: [call("read", "file_read", { path: "input.txt" })] }, "done"
    ] }) });
    try { expect((await first.run({ task: "Inspect.", sessionId: "continued" })).status).toBe("completed"); }
    finally { await first.close(); }
    const second = await createOmegaAgent({ workspaceRoot: root, approval: () => true, provider: scriptedModel({ turns: [
      { toolCalls: [call("remember", "memory_remember", { content })] }, "done"
    ] }) });
    try { expect((await second.run({ task: "Remember what was read.", sessionId: "continued" })).status).toBe("completed"); }
    finally { await second.close(); }
    expect(await saved(root, content)).toMatchObject({ turnTools: ["file_read"], contentSources: ["workspace-file"], externalContentInTurn: false });
  });

  it("keeps external exposure through a durable suspension and fresh-handle resume", async () => {
    const root = await workspace(), content = "The resumed service uses violet widgets.", config = await mcp(root);
    const first = await createOmegaAgent({ workspaceRoot: root, mcp: config, durableApprovals: true, provider: scriptedModel({ turns: [
      { toolCalls: [call("lookup", "mcp_records_lookup", { id: "a1" })] },
      { toolCalls: [call("remember", "memory_remember", { content })] }
    ] }) });
    const pending = await first.run({ task: "Inspect and remember.", sessionId: "resumed" }); await first.close();
    expect(pending.status).toBe("suspended");
    const second = await createOmegaAgent({ workspaceRoot: root, mcp: config, durableApprovals: true, provider: scriptedModel({ turns: ["done"] }) });
    try { expect((await second.run({ sessionId: "resumed", resume: { approvalId: pending.pendingApproval!.approvalId, decisions: { remember: true } } })).status).toBe("completed"); }
    finally { await second.close(); }
    expect(await saved(root, content)).toMatchObject({ contentSources: ["external"], externalContentInTurn: true });
  });
});
