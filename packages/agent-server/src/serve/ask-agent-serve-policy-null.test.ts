// A served project whose agent sets `askPolicy: null` does not load: the entry carries the named error from core, so a
// serve starts no runs that would fail on it. The importModule seam stands in for evaluating the project's module, which
// builds the agent or the app as a project file would. Deterministic: no model is called, no server is started.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, createOmega, type AgentSpec } from "@omega/core";
import { discoverStudioProject, loadStudioProject } from "@omega/studio";

const NULL_POLICY_MESSAGE = 'Agent "ledger": askPolicy must be an object or left out. Leave it out to take asks from any agent of the workspace, or set askPolicy: { from: "none" } to take none.';

let dir: string | undefined;
afterEach(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

async function loadWith(build: () => Record<string, unknown>) {
  dir = await mkdtemp(path.join(tmpdir(), "omega-ask-policy-null-"));
  const modulePath = path.join(dir, "concierge.ts");
  await writeFile(modulePath, "export {};\n");
  const { project } = await loadStudioProject({
    name: "ask-policy-null", root: dir, source: "manifest",
    declarations: [{ type: "module", id: "concierge", kind: "agent", label: "concierge", modulePath, module: "./concierge.ts", export: "concierge" }]
  }, { env: {}, importModule: async () => build() });
  return project.entries[0];
}

describe("serve: a project agent with askPolicy: null", () => {
  it("an agent() with askPolicy: null fails the entry's load with InvalidAskPolicyError and its message", async () => {
    const entry = await loadWith(() => {
      const concierge = agent({ id: "concierge", name: "Concierge", instructions: "Help." });
      const ledger = agent({ id: "ledger", name: "Ledger", instructions: "Keep the books.", askPolicy: null } as never);
      return { concierge, app: createOmega({ agents: [concierge, ledger] }) };
    });
    expect(entry?.loadError).toMatchObject({ code: "module_failed", message: `Entry "concierge": importing ./concierge.ts failed: InvalidAskPolicyError: ${NULL_POLICY_MESSAGE}` });
  });

  it("a plain agent spec with askPolicy: null in createOmega({ agents }) fails the entry's load the same way", async () => {
    const entry = await loadWith(() => {
      const concierge = agent({ id: "concierge", name: "Concierge", instructions: "Help." });
      const ledger = { id: "ledger", name: "Ledger", instructions: "Keep the books.", model: "echo", tools: [], askPolicy: null } as unknown as AgentSpec;
      return { concierge, app: createOmega({ agents: [concierge, ledger] }) };
    });
    expect(entry?.loadError).toMatchObject({ code: "module_failed", message: `Entry "concierge": importing ./concierge.ts failed: InvalidAskPolicyError: ${NULL_POLICY_MESSAGE}` });
  });

  it("an omega.agent.json with askPolicy: null fails the entry's load with the $.askPolicy issue", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-ask-policy-null-"));
    await writeFile(path.join(dir, "omega.agent.json"), JSON.stringify({ id: "ledger", name: "Ledger", instructions: "Keep the books.", model: "echo", tools: [], askPolicy: null }));
    const { project } = await loadStudioProject(discoverStudioProject(dir), { env: {} });
    expect(project.entries[0]?.loadError).toMatchObject({ code: "invalid_entry", message: expect.stringContaining('$.askPolicy: must be an object or left out. Leave it out to take asks from any agent of the workspace, or set askPolicy: { from: "none" } to take none.') });
  });

  it("the error carries code invalid_ask_policy and the name InvalidAskPolicyError", () => {
    let caught: { name?: string; code?: string } = {};
    try {
      createOmega({ agents: [{ id: "ledger", name: "Ledger", instructions: "Keep the books.", model: "echo", tools: [], askPolicy: null } as unknown as AgentSpec] });
    } catch (error) {
      caught = error as { name?: string; code?: string };
    }
    expect({ name: caught.name, code: caught.code }).toEqual({ name: "InvalidAskPolicyError", code: "invalid_ask_policy" });
  });
});
