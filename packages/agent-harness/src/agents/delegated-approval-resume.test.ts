import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createOmegaAgent } from "./create.js";
import { approval, config, provider } from "./delegated-approval.fixture.js";
import { agentId, cleanup, workspace } from "./phase3.fixture.js";
import { readOmegaAgentSession } from "./session-read.js";
import { sessionPaths } from "./session-store.js";
import type { CreateOmegaAgentOptions, OmegaAgentEvent, OmegaAgentHandle, OmegaAgentRunResult } from "./types.js";

// Additive factory option: keep these RED specifications compilable before the option ships.
type DelegatedOptions = CreateOmegaAgentOptions & { readonly delegatedApprovals?: "suspend" };
const dirs: string[] = [];
const handles: OmegaAgentHandle[] = [];
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); await cleanup(dirs); });
const exists = (file: string) => readFile(file).then(() => true, () => false);
async function assertSuspendedEffects(root: string) {
  expect(await readFile(path.join(root, "before.txt"), "utf8")).toBe("first effect");
  expect(await readFile(path.join(root, "same.txt"), "utf8")).toBe("same-turn effect");
  await expect(readFile(path.join(root, "approved.txt"))).rejects.toMatchObject({ code: "ENOENT" });
}
async function open(options: DelegatedOptions) {
  const handle = await createOmegaAgent(options); handles.push(handle); return handle;
}
async function suspend(root: string) {
  const model = provider();
  const handle = await open({ ...config(root), provider: model, approval });
  const result = await handle.run({ task: "Delegate the writing.", sessionId: "delegated" });
  expect(result.status).toBe("suspended");
  expect(result.session?.execution).toBe("suspended");
  expect(result.pendingApproval?.requests).toEqual([
    expect.objectContaining({ callId: "cw", toolName: "file_write", arguments: { path: "approved.txt", content: "approved exact effect" } })
  ]);
  return { handle, model, result, pending: result.pendingApproval! };
}
async function collect(stream: AsyncIterable<OmegaAgentEvent>): Promise<{ events: OmegaAgentEvent[]; result: OmegaAgentRunResult }> {
  const events: OmegaAgentEvent[] = [];
  for await (const event of stream) events.push(event);
  const last = events.at(-1);
  if (last?.type !== "finish") throw new Error("no finish event");
  return { events, result: last.result };
}

describe("delegated approval suspend and resume (deterministic fixtures)", () => {
  it("exposes the specialist's exact pending approval on the suspended root", async () => {
    const root = await workspace(dirs);
    const { model, pending } = await suspend(root);
    expect(pending).toMatchObject({ sessionId: "delegated", agent: "writer" });
    expect(model.requests.map(agentId)).toEqual(["omega-agents-application", "writer", "writer"]);
    expect(await exists(path.join(root, "approved.txt"))).toBe(false);
    expect((await readOmegaAgentSession(root, "delegated"))?.pendingApproval).toEqual(pending);
    // The durable record, not an in-memory closure, must contain the exact child's pending operation.
    const record = await readFile(sessionPaths(root, "delegated").decision, "utf8");
    expect(record).toContain("approved exact effect");
    expect(record).toContain("same-turn effect");
  });

  it("writes both earlier effects before suspension and does not replay them on approval", async () => {
    const root = await workspace(dirs);
    const { handle, model, pending } = await suspend(root);
    await assertSuspendedEffects(root);
    // External observations distinguish replay from identical overwrites in both prior and pending turns.
    await writeFile(path.join(root, "before.txt"), "prior turn must not run again");
    await writeFile(path.join(root, "same.txt"), "same turn must not run again");
    const resumed = await handle.run({ sessionId: "delegated", resume: { approvalId: pending.approvalId, decisions: { cw: true } } });
    expect(resumed.status).toBe("completed");
    expect(resumed.output).toContain("parent received:");
    expect(resumed.output).toContain("writer result:");
    expect(await readFile(path.join(root, "approved.txt"), "utf8")).toBe("approved exact effect");
    expect(await readFile(path.join(root, "before.txt"), "utf8")).toBe("prior turn must not run again");
    expect(await readFile(path.join(root, "same.txt"), "utf8")).toBe("same turn must not run again");
    expect(model.requests).toHaveLength(5);
    expect(resumed.session?.execution).toBe("idle");
  });

  it("denies the exact child tool and lets the specialist and parent continue", async () => {
    const root = await workspace(dirs);
    const { handle, pending } = await suspend(root);
    const resumed = await handle.run({ sessionId: "delegated", resume: { approvalId: pending.approvalId, decisions: { cw: false } } });
    expect(resumed.status).toBe("completed");
    expect(resumed.output).toContain("rejected");
    expect(resumed.output).toContain("writer result:");
    expect(await exists(path.join(root, "approved.txt"))).toBe(false);
  });

  it("resumes the same child session in a fresh OS process without replanning or replaying writes", async () => {
    const root = await workspace(dirs);
    const fixture = fileURLToPath(new URL("./delegated-approval-process.fixture.ts", import.meta.url));
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    const runProcess = async (...args: string[]) => {
      const { stdout } = await promisify(execFile)(process.execPath, ["--import", tsx, fixture, root, ...args], {
        env: { HOME: root, PATH: path.dirname(process.execPath) }, timeout: 20_000
      });
      return JSON.parse(stdout);
    };
    const suspended = await runProcess(); // execFile resolves only after the suspending process exits.
    expect(suspended).toMatchObject({ status: "suspended", childSession: expect.any(String),
      requests: ["omega-agents-application", "writer", "writer"] });
    const pending = (await readOmegaAgentSession(root, "delegated"))?.pendingApproval;
    expect(pending?.requests.map(request => request.callId)).toEqual(["cw"]);
    await assertSuspendedEffects(root);
    await writeFile(path.join(root, "before.txt"), "restart prior sentinel");
    await writeFile(path.join(root, "same.txt"), "restart pending sentinel");
    const resumed = await runProcess(pending!.approvalId);
    expect(resumed).toMatchObject({ status: "completed", childSession: suspended.childSession, prompts: [],
      requests: ["writer", "omega-agents-application"], output: expect.stringContaining("writer result:") });
    expect(await readFile(path.join(root, "before.txt"), "utf8")).toBe("restart prior sentinel");
    expect(await readFile(path.join(root, "same.txt"), "utf8")).toBe("restart pending sentinel");
    expect(await readFile(path.join(root, "approved.txt"), "utf8")).toBe("approved exact effect");
    await expect(readFile(sessionPaths(root, "delegated").decision)).rejects.toMatchObject({ code: "ENOENT" });
  }, 45_000);

  it("rejects a decision for another call id without consuming the pending approval", async () => {
    const root = await workspace(dirs);
    const { handle, model, pending } = await suspend(root);
    const calls = model.requests.length;
    await expect(handle.run({ sessionId: "delegated", resume: { approvalId: pending.approvalId, decisions: { delegate: true } } }))
      .rejects.toMatchObject({ code: "not_suspended" });
    expect(model.requests).toHaveLength(calls);
    expect(await exists(path.join(root, "approved.txt"))).toBe(false);
    expect((await readOmegaAgentSession(root, "delegated"))?.pendingApproval).toEqual(pending);
    const resumed = await handle.run({ sessionId: "delegated", resume: { approvalId: pending.approvalId, decisions: { cw: true } } });
    expect(resumed.status).toBe("completed");
    await expect(handle.run({ sessionId: "delegated", resume: { approvalId: pending.approvalId, decisions: { cw: true } } }))
      .rejects.toMatchObject({ code: "not_suspended" });
  });

  it("keeps option-off behavior: specialist suspend is a denial and the root completes", async () => {
    const root = await workspace(dirs);
    const defaults = { ...config(root), delegatedApprovals: "deny" as const };
    const handle = await open({ ...defaults, provider: provider(), approval });
    const { events, result } = await collect(handle.stream({ task: "Delegate the writing.", sessionId: "delegated" }));
    expect(result.status).toBe("completed");
    expect(result.pendingApproval).toBeUndefined();
    expect(result.output).toContain("rejected");
    expect(events.some((event) => event.type === "suspended")).toBe(false);
    expect(await exists(path.join(root, "approved.txt"))).toBe(false);
  });
});
