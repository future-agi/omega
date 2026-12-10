import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent, readOmegaAgentSession, type CreateOmegaAgentOptions, type OmegaAgentEvent } from "./index.js";
import { agentId, allText, call, cleanup, SECRET, toolText, workspace } from "./phase3.fixture.js";

const dirs: string[] = [];
afterEach(() => cleanup(dirs));
const specialist = (name = "writer", tools = ["file_read", "file_write"]) => ({ name, description: `${name} specialist`, instructions: `You are ${name}. Complete the user's task.`, tools });
// Structural typing keeps these feature tests runnable against B2, which ignores the new option.
const options = (extra: Record<string, unknown>) => extra as unknown as CreateOmegaAgentOptions;
const transfer = (toAgentId: string) => ({ content: "Transferring control", handoff: { toAgentId, reason: `Continue with ${toAgentId}` } });
async function eventsOf(handle: Awaited<ReturnType<typeof createOmegaAgent>>, input: Parameters<typeof handle.stream>[0]) {
  const events: OmegaAgentEvent[] = [];
  for await (const event of handle.stream(input)) events.push(event);
  const last = events.at(-1);
  if (last?.type !== "finish") throw new Error("No finish event");
  return { events, result: last.result };
}

describe("Omega Agents native control-transfer handoffs", () => {
  it("the declared target takes over, writes a real artifact, and retains the transfer across a restart", async () => {
    const root = await workspace(dirs);
    const seen: string[] = [];
    const provider = functionModel({ respond(request) {
      const id = agentId(request); seen.push(id);
      if (id === "omega-agents-application") return { toolCalls: [call("handoff", "omega_handoff", { agent: "writer", reason: "Write the report" })] };
      if (!request.messages.some((m) => m.role === "tool" && m.toolCallId === "artifact")) {
        expect(allText(request)).toContain("Keep the report factual");
        expect(allText(request)).toContain("Write handoff-report.txt");
        return { toolCalls: [call("artifact", "file_write", { path: "handoff-report.txt", content: "Written by the active specialist.\n" })] };
      }
      return "The specialist completed the report.";
    } });
    const config = options({ provider, workspaceRoot: root, instructions: "Keep the report factual", approval: () => true,
      handoffs: { specialists: [specialist()], maxDepth: 2 } });
    const handle = await createOmegaAgent(config);
    const { events, result } = await eventsOf(handle, { task: "Write handoff-report.txt", sessionId: "handoff-history" });
    expect(result.status).toBe("completed");
    expect(result.output).toBe("The specialist completed the report.");
    expect(handle.capabilities.find((c) => c.name === "delegation and handoffs")?.status).toBe("configured");
    expect(handle.capabilities.find((c) => c.name === "native handoffs")?.status).toBe("configured");
    expect(seen).toEqual(["omega-agents-application", "writer", "writer"]);
    expect(await readFile(path.join(root, "handoff-report.txt"), "utf8")).toBe("Written by the active specialist.\n");
    expect(result).toMatchObject({ activeAgent: "writer", handoffs: [{ from: "omega-agents-application", to: "writer", depth: 1 }] });
    expect(events).toContainEqual(expect.objectContaining({ type: "handoff", action: "transferred", from: "omega-agents-application", to: "writer", depth: 1 }));
    expect(events).toContainEqual(expect.objectContaining({ type: "tool-start", agent: "writer", tool: "file_write" }));
    await handle.close();
    const snapshot = await readOmegaAgentSession(root, "handoff-history");
    expect(JSON.stringify(snapshot)).toContain("omega_handoff");
    expect(JSON.stringify(snapshot)).toContain("handoff-report.txt");
    const restarted = await createOmegaAgent(config);
    const again = await restarted.run({ task: "Write handoff-report.txt again", sessionId: "handoff-history" });
    expect(again.status).toBe("completed");
    expect(again.session!.restoredMessages).toBeGreaterThan(0);
    await restarted.close();
  });

  it("rejects permission widening at creation and at a narrowed specialist's next transfer", async () => {
    const root = await workspace(dirs);
    const provider = functionModel({ respond: (request) => transfer(agentId(request) === "omega-agents-application" ? "reader" : "writer") });
    await expect(createOmegaAgent(options({ provider, workspaceRoot: root,
      handoffs: { specialists: [specialist("network", ["sandbox_shell"])] } }))).rejects.toThrow(/never gains|does not have|widen/i);
    await expect(createOmegaAgent(options({ provider, workspaceRoot: root,
      handoffs: { specialists: [{ ...specialist(), env: { ACCESS: "ungranted" } }] } }))).rejects.toThrow(/unsupported|unknown/i);
    const handle = await createOmegaAgent(options({ provider, workspaceRoot: root,
      handoffs: { specialists: [specialist("reader", ["file_read"]), specialist()], maxDepth: 3 } }));
    const result = await handle.run("Route through the reader");
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/widen/i);
    expect(provider.requests.map(agentId)).toEqual(["omega-agents-application", "reader"]);
    await handle.close();
  });

  it("inherited protected paths and per-call approvals remain enforced for the active target", async () => {
    const root = await workspace(dirs);
    const results: string[] = [];
    const approvals: string[] = [];
    const provider = functionModel({ respond(request) {
      if (agentId(request) === "omega-agents-application") return transfer("writer");
      if (!request.messages.some((m) => m.toolCallId === "env")) return { toolCalls: [
        call("env", "file_read", { path: ".env" }), call("secret", "file_read", { path: "service_account.json" }),
        call("write", "file_write", { path: "denied.txt", content: "must not write" }),
        call("network", "sandbox_shell", { command: "env" })] };
      for (const id of ["env", "secret", "write", "network"]) results.push(toolText(request, id));
      return "Restrictions retained";
    } });
    const handle = await createOmegaAgent(options({ provider, workspaceRoot: root,
      approval: (_r: unknown, context: { agent?: string }) => { approvals.push(context.agent ?? "main"); return false; },
      handoffs: { specialists: [specialist()] } }));
    const result = await handle.run("Probe restrictions");
    expect(result.status).toBe("completed");
    expect(results).toHaveLength(4);
    for (const text of results) expect(text).toMatch(/denied|protected|not permitted|refused|rejected/i);
    expect(approvals).toEqual(["writer"]);
    expect(JSON.stringify(provider.requests)).not.toContain(SECRET);
    expect(await readdir(root)).not.toContain("denied.txt");
    await handle.close();
  });

  it("cancels the shared invocation during the specialist's pending approval", async () => {
    const root = await workspace(dirs);
    const abort = new AbortController();
    const provider = functionModel({ respond: (request) => agentId(request) === "omega-agents-application" ? transfer("writer")
      : { toolCalls: [call("blocked", "file_write", { path: "canceled.txt", content: "no" })] } });
    const handle = await createOmegaAgent(options({ provider, workspaceRoot: root, handoffs: { specialists: [specialist()] },
      approval: (_r: unknown, context: { signal: AbortSignal }) => {
        abort.abort(new Error("Stop both agents"));
        return new Promise<boolean>((resolve) => { if (context.signal.aborted) resolve(false); else context.signal.addEventListener("abort", () => resolve(false), { once: true }); });
      } }));
    const result = await handle.run({ task: "Write", signal: abort.signal });
    expect(result.status).toBe("canceled");
    expect(provider.requests.map(agentId)).toEqual(["omega-agents-application", "writer"]);
    expect(await readdir(root)).not.toContain("canceled.txt");
    await handle.close();
  });

  it("bounds transfer depth and never calls the parent again to integrate a target's answer", async () => {
    const root = await workspace(dirs);
    const provider = functionModel({ respond: (r) => transfer(agentId(r) === "omega-agents-application" ? "one" : "two") });
    const handle = await createOmegaAgent(options({ provider, workspaceRoot: root,
      handoffs: { specialists: [specialist("one"), specialist("two")], maxDepth: 1 } }));
    const result = await handle.run("Transfer");
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/handoff depth limit/i);
    expect(provider.requests.map(agentId)).toEqual(["omega-agents-application", "one"]);
    await handle.close();
  });

  it("refuses undeclared handoff targets without invoking them", async () => {
    const root = await workspace(dirs);
    const provider = functionModel({ respond: () => transfer("undeclared") });
    const handle = await createOmegaAgent(options({ provider, workspaceRoot: root, handoffs: { specialists: [specialist()] } }));
    const result = await handle.run("Transfer");
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/allowlist|undeclared/i);
    expect(provider.calls).toBe(1);
    await handle.close();
  });

  it("uses one model-call budget across the native handoff chain", async () => {
    const root = await workspace(dirs);
    const provider = functionModel({ respond: (r) => agentId(r) === "omega-agents-application" ? transfer("writer") : "finished" });
    const handle = await createOmegaAgent(options({ provider, workspaceRoot: root, maxModelCalls: 1, handoffs: { specialists: [specialist()] } }));
    const result = await handle.run("Transfer");
    expect(result.status).toBe("budget_exhausted");
    expect(result.modelCalls).toBe(1);
    expect(provider.calls).toBe(1);
    await handle.close();
  });

  it("persists multiple native hops without rewriting earlier committed history", async () => {
    const root = await workspace(dirs);
    const provider = functionModel({ respond: (r) => {
      const id = agentId(r);
      if (id === "omega-agents-application") return { toolCalls: [call("h1", "omega_handoff", { agent: "one", reason: "first" })] };
      if (id === "one") return { toolCalls: [call("h2", "omega_handoff", { agent: "two", reason: "second" })] };
      return "Two completed";
    } });
    const handle = await createOmegaAgent(options({ provider, workspaceRoot: root,
      handoffs: { specialists: [specialist("one"), specialist("two")], maxDepth: 2 } }));
    const result = await handle.run({ task: "Use two specialists", sessionId: "two-hops" });
    expect(result.status).toBe("completed");
    expect(result).toMatchObject({ activeAgent: "two", handoffs: [{ to: "one" }, { to: "two" }] });
    expect(result.session?.durable).toBe(true);
    expect(JSON.stringify(await readOmegaAgentSession(root, "two-hops"))).toContain("h2");
    await handle.close();
  });
});
