import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryTraceSink, type JsonObject } from "@omega/core";
import { scriptedModel, functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { omegaAgentsProfile } from "./profile.js";
import { createHarnessRuntimeComposition } from "../agent/runtime-composition.js";
import type { OmegaAgentEvent } from "./types.js";

const dirs: string[] = [];
async function fixture() { const dir = await mkdtemp(path.join(tmpdir(), "omega-agents-phase1-")); dirs.push(dir); return dir; }
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); vi.restoreAllMocks(); });
const call = (id: string, name: string, args: JsonObject) => ({ id, name, arguments: args });

describe("Omega Agents Phase 1 application", () => {
  it("requires a model before any workspace/provider work and validates finite limits", async () => {
    await expect(createOmegaAgent({ workspaceRoot: "/does-not-exist" })).rejects.toThrow(/explicit model/);
    const provider = scriptedModel({ turns: ["not called"] });
    for (const maxModelCalls of [NaN, Infinity, -1, 0, 1.2]) {
      await expect(createOmegaAgent({ provider, workspaceRoot: "/does-not-exist", maxModelCalls })).rejects.toThrow(/maxModelCalls/);
    }
    expect(provider.calls).toBe(0);
  });

  it("plans, reads real evidence, approves/denies distinct writes, produces an artifact and streams actual events", async () => {
    const root = await fixture(); await writeFile(path.join(root, "input.txt"), "total=42\n");
    const model = scriptedModel({ stream: true, turns: [
      { toolCalls: [call("plan", "omega_todo", { action: "add", title: "Read evidence and write report" })] },
      { toolCalls: [call("start", "omega_todo", { action: "start", id: "g1" }), call("read", "file_read", { path: "input.txt" })] },
      (request) => { expect(JSON.stringify(request.messages)).toContain("total=42"); return { toolCalls: [call("deny", "file_write", { path: "unapproved/denied.txt", content: "must not exist" })] }; },
      { toolCalls: [call("edit", "workspace_edit", { path: "input.txt", oldText: "total=42", newText: "total=42 verified" })] },
      { toolCalls: [call("write", "file_write", { path: "report.txt", content: "The verified total is 42.\n" })] },
      { toolCalls: [call("complete", "omega_todo", { action: "complete", id: "g1" })] },
      "Report saved from the real fixture."
    ] });
    const approved: string[] = []; const local = new InMemoryTraceSink();
    const handle = await createOmegaAgent({ provider: model, workspaceRoot: root, trace: local,
      approval: (request) => { approved.push(request.callId); return request.callId !== "deny"; } });
    const events: OmegaAgentEvent[] = [];
    for await (const event of handle.stream("Read the total; verify and report it.")) events.push(event);
    const result = events.findLast((event) => event.type === "finish")!;
    expect(result.type).toBe("finish"); if (result.type !== "finish") throw new Error("missing finish");
    expect(result.result.status).toBe("completed");
    expect(result.result.modelCalls).toBe(7); expect(result.result.toolCalls).toBe(7);
    expect(result.result.composition).toEqual(createHarnessRuntimeComposition({ profile: omegaAgentsProfile() }).provenance);
    expect(await readFile(path.join(root, "report.txt"), "utf8")).toBe("The verified total is 42.\n");
    expect(await readFile(path.join(root, "input.txt"), "utf8")).toBe("total=42 verified\n");
    expect(await readdir(root)).toEqual([".omega", "input.txt", "report.txt"]);
    expect(approved).toEqual(["deny", "edit", "write"]);
    expect(events.some((e) => e.type === "tool-result" && !e.ok && e.tool === "file_write")).toBe(true);
    expect(events.some((e) => e.type === "model" && e.event.kind === "model.stream.delta")).toBe(true);
    expect(events.some((e) => e.type === "todo" && e.state.items[0]?.status === "in_progress")).toBe(true);
    expect(handle.todos.items[0]?.status).toBe("completed");
    expect(local.events.some((e) => e.kind === "tool.preaction.authorized")).toBe(true);
    expect(model.requests[0]!.tools.map((tool) => tool.name).filter((name) => !name.startsWith("browser_")).sort()).toEqual(["file_list", "file_read", "file_write", "memory_recall", "memory_remember", "omega_todo", "workspace_edit", "workspace_search"]);
    expect(model.requests[0]!.tools.map((tool) => tool.name)).toContain("browser_open"); // on by default
    await handle.close(); await expect(handle.run("again")).rejects.toThrow(/closed/);
  });

  it.each([undefined, false])("denies without an explicit true callback, retaining original bytes and directories (%s)", async (decision) => {
    const root = await fixture(); await writeFile(path.join(root, "keep.txt"), "unchanged");
    const provider = scriptedModel({ turns: [{ toolCalls: [call("write", "file_write", { path: "keep.txt", content: "oops" }), call("new", "file_write", { path: "new/deep.txt", content: "oops" })] }, "Denied."] });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, ...(decision === undefined ? {} : { approval: () => decision }) });
    const result = await handle.run("write");
    expect(result.toolsUsed).toEqual([]); expect(await readFile(path.join(root, "keep.txt"), "utf8")).toBe("unchanged");
    expect(await readdir(root)).toEqual([".omega", "keep.txt"]); await handle.close();
  });

  it("protects internal, credential, receipt, traversal, symlink and hardlink targets even with approval", async () => {
    const root = await fixture(), outside = await fixture();
    const credentialFixtureName = ["synthetic-", "credentials.json"].join("");
    await mkdir(path.join(root, ".omega")); await writeFile(path.join(root, ".omega", "audit.json"), "private evidence");
    await writeFile(path.join(root, ".env"), "private env"); await writeFile(path.join(root, credentialFixtureName), "private key");
    await writeFile(path.join(outside, "keep.txt"), "outside");
    await symlink(outside, path.join(root, "escape")); await symlink(".omega", path.join(root, "alias"));
    await link(path.join(root, ".env"), path.join(root, "hard-alias.txt"));
    const paths = ["../keep.txt", path.join(outside, "keep.txt"), "escape/keep.txt", "alias/audit.json", ".omega/audit.json", ".env", credentialFixtureName, "receipts.json", "nested/.omega/audit.json", "hard-alias.txt"];
    const provider = scriptedModel({ turns: [{ toolCalls: paths.flatMap((target, i) => [call(`read${i}`, "file_read", { path: target }), call(`write${i}`, "file_write", { path: target, content: "bad" })]) }, "All refused."] });
    const events: OmegaAgentEvent[] = []; const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true });
    for await (const event of handle.stream("try paths")) events.push(event);
    const results = events.filter((e) => e.type === "tool-result"); expect(results).toHaveLength(20);
    expect(results.filter((e) => e.type === "tool-result" && e.ok)).toEqual([]);
    expect(await readFile(path.join(root, ".omega", "audit.json"), "utf8")).toBe("private evidence");
    expect(await readFile(path.join(root, ".env"), "utf8")).toBe("private env");
    expect(await readFile(path.join(outside, "keep.txt"), "utf8")).toBe("outside");
    expect(await readdir(root)).not.toContain("nested"); await handle.close();
  });

  it("bounds todos and search, exposes no shell/network, and carries no state across runs", async () => {
    const root = await fixture(); await mkdir(path.join(root, ".omega")); await writeFile(path.join(root, ".omega", "trace"), "needle hidden");
    await writeFile(path.join(root, "note.txt"), "needle visible\n");
    const provider = scriptedModel({ turns: [
      { toolCalls: [call("todo1", "omega_todo", { action: "add", title: "one" }), call("todo2", "omega_todo", { action: "add", title: "two" }), call("search", "workspace_search", { query: "needle" }), call("shell", "terminal_exec", { command: "env" })] },
      (request) => { const history = JSON.stringify(request.messages); expect(history).toContain("needle visible"); expect(history).not.toContain("needle hidden"); return "first"; },
      (request) => { expect(JSON.stringify(request.messages)).not.toContain("needle visible"); return "second"; }
    ] });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, maxTodoItems: 1, persistence: "ephemeral" });
    const result = await handle.run("search and plan"); expect(result.todos.items).toHaveLength(1); expect(result.toolsUsed).not.toContain("terminal_exec");
    expect((await handle.run("another task")).todos.items).toEqual([]);
    // Explicit ephemeral mode disables durable sessions; other batteries remain opt-in.
    expect(handle.capabilities.filter((item) => /memory|recovery|compaction|delegation|Studio/.test(item.name)).every((item) => item.status === "unavailable")).toBe(true);
    expect(handle.capabilities.find((item) => item.name === "named conversation sessions")?.status).toBe("unavailable");
    expect(await readdir(root)).not.toContain("agents");
    expect(await readdir(path.join(root, ".omega"))).toEqual(["trace"]);
    await handle.close();
  });
});
