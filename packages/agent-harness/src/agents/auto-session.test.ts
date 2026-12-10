import { mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { scriptedModel } from "@omega/core/testing";
import { createOmegaAgent, readOmegaAgentSession } from "./index.js";

const dirs: string[] = [];
async function workspace() { const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-auto-"))); dirs.push(root); return root; }
afterEach(async () => { await Promise.all(dirs.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

it("a handle continues its generated conversation, while a one-run explicit id does not replace its default", async () => {
  const root = await workspace();
  const provider = scriptedModel({ turns: ["default answer", "explicit answer", "default continued"] });
  const handle = await createOmegaAgent({ provider, workspaceRoot: root });
  try {
    expect(handle.sessionId).toEqual(expect.any(String));
    // Creating an unused handle must not create an empty session directory.
    expect(await readdir(root)).toEqual([]);
    const first = await handle.run("default prompt");
    const override = await handle.run({ task: "explicit prompt", sessionId: "explicit" });
    const next = await handle.run("default next");
    expect(first.sessionId).toBe(handle.sessionId);
    expect(override.sessionId).toBe("explicit");
    expect(next.sessionId).toBe(handle.sessionId);
    expect(next.session).toMatchObject({ restoredMessages: 2, messages: 4, durable: true });
    expect(JSON.stringify(provider.requests[2]!.messages)).toContain("default prompt");
    expect(JSON.stringify(provider.requests[2]!.messages)).not.toContain("explicit prompt");
    expect(await readOmegaAgentSession(root, handle.sessionId!)).toBeDefined();
  } finally { await handle.close(); }
});

it("automatic durability refuses a planted private-directory symlink before the provider is called, without an ephemeral fallback", async () => {
  const root = await workspace(), outside = await workspace();
  await symlink(outside, path.join(root, ".omega"));
  const provider = scriptedModel({ turns: ["must not call"] });
  const handle = await createOmegaAgent({ provider, workspaceRoot: root });
  try {
    await expect(handle.run("x")).rejects.toMatchObject({ code: "unsafe_path" });
    expect(provider.calls).toBe(0);
    expect(await readdir(outside)).toEqual([]);
  } finally { await handle.close(); }
});

it("an ephemeral handle has independent consecutive invocations and no durable-session capability", async () => {
  const root = await workspace();
  const provider = scriptedModel({ turns: [{ toolCalls: [{ id: "remember", name: "memory_remember", arguments: { content: "must not persist" } }] }, "discard me", "fresh"] });
  const handle = await createOmegaAgent({ provider, workspaceRoot: root, persistence: "ephemeral", durableApprovals: false,
    approval: () => true, memory: { scope: "notes", gate: { evaluate: () => ({ allowed: true, reason: "host grant" }) } } });
  try {
    expect(handle.persistence).toBe("ephemeral");
    expect(handle.sessionId).toBeUndefined();
    await expect(handle.reconcile({ sessionId: "not-an-ephemeral-session", outcomes: {} })).rejects.toThrow(/ephemeral/);
    const first = await handle.run("old prompt");
    const next = await handle.run("new prompt");
    expect(first.sessionId).not.toBe(next.sessionId);
    expect(next.session).toBeUndefined();
    expect(JSON.stringify(provider.requests[1]!.messages)).toContain("Memory write denied");
    expect(JSON.stringify(provider.requests[2]!.messages)).not.toContain("old prompt");
    expect(handle.capabilities.find((c) => c.name === "named conversation sessions")).toMatchObject({ status: "unavailable", detail: expect.stringContaining("ephemeral") });
    for (const name of ["long-term memory", "checkpoint and approval recovery"]) {
      expect(handle.capabilities.find((c) => c.name === name)?.status).toBe("unavailable");
    }
    expect(await readdir(root)).toEqual([]);
  } finally { await handle.close(); }
});
