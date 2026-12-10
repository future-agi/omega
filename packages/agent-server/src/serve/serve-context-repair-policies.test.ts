// `omega serve --context-repair-policy-record-store`: the promoted context repair policy of a served project's
// agent shapes the runs the server executes, though the project's app passes no `contextRepairPolicies` of its
// own. The server names the policy and context stores in its worker's environment and the worker runs each
// attempt inside runWithContextRepairPolicies. Deterministic: a function model that answers with its system
// prompt, temp-dir file stores; the only network is the loopback server the test starts.
import { copyFile, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FileContextRepairPolicyStore, FileContextVersionRegistry, FileMemoryStore, agent, applyContextVersionRepairPolicy, buildContextPack,
  compareContextVersionRepair, createContextVersionRepairOptimizationPlan, planContextRepairPolicyPromotion,
  rehearseContextVersionRepairOptimizationPlan, retireContextRepairPolicy, type ContextRepairPolicyRecord
} from "@omega/core";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startAgentServer, withoutServerToken, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-repair-policy-fixture", import.meta.url));
const QUESTION = "How long do refunds take?";
const handles: AgentServerHandle[] = [];
let dir: string;
let memoryFile: string;
let contextStore: string;
let recordStore: string;
let policy: ContextRepairPolicyRecord;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-serve-repair-policy-"));
  memoryFile = path.join(dir, "memory.json");
  contextStore = path.join(dir, "contexts.json");
  recordStore = path.join(dir, "context-repair-policy-records.json");
  const memory = new FileMemoryStore(memoryFile);
  const put = (content: string, importance: number) => memory.put({ scope: "agent", agentId: "advisor", kind: "semantic", content, tags: [], importance });
  const m1 = await put("Refunds take 5 days to arrive.", 0.9);
  const m2 = await put("Refunds above 500 USD take a manager approval.", 0.8);
  const spec = agent({ id: "advisor", name: "Advisor", instructions: "Answer from memory.", model: "serve-repair-policy-advisor", tools: [], memory: { enabled: true, scopes: ["agent"], topK: 1 } }).spec;
  const contexts = new FileContextVersionRegistry(contextStore);
  const before = await contexts.capture({ pack: buildContextPack([{ record: m1, score: 1 }], { query: QUESTION }), agent: spec, source: "manual" });
  const after = await contexts.capture({ pack: buildContextPack([{ record: m1, score: 1 }, { record: m2, score: 1 }], { query: QUESTION }), agent: spec, source: "manual" });
  const generatedAt = "2030-03-01T00:00:00.000Z";
  const comparison = compareContextVersionRepair(before, after, { maxOmitted: 0, minAddedRefs: 1, generatedAt });
  const plan = createContextVersionRepairOptimizationPlan(comparison, { minScoreToPromote: 0.5, generatedAt });
  const rehearsal = rehearseContextVersionRepairOptimizationPlan(plan, {
    generatedAt,
    reviewedActionIds: plan.actions.filter((action) => action.status === "review_required").map((action) => action.id),
    completedActionIds: plan.actions.filter((action) => action.kind === "rehearse_repair").map((action) => action.id),
    rehearsalEvidenceRefs: ["rehearsal-1"]
  });
  const application = applyContextVersionRepairPolicy(rehearsal, { generatedAt, actorId: "ops", applicationEvidenceRefs: ["review-1"] });
  const promotion = planContextRepairPolicyPromotion({ application, capture: after, status: "promoted", reviewerId: "ops" });
  expect(promotion.ready).toBe(true);
  policy = await new FileContextRepairPolicyStore(recordStore).save(promotion.createInput!);
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

async function serveAndAsk(policies: boolean): Promise<string> {
  return (await serve(policies))();
}

interface ServeOptions { readonly projectPath?: string; readonly env?: Record<string, string> }

/** Starts a server for the fixture project and returns a function that runs `advise` on it once. */
async function serve(policies: boolean, options: ServeOptions = {}): Promise<() => Promise<string>> {
  const token = mintServeToken();
  // The shell's own policy variables must not decide what a test serves: only the options may name them.
  const inherited = withoutServerToken(process.env);
  delete inherited.OMEGA_STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE;
  delete inherited.OMEGA_STUDIO_CONTEXT_STORE;
  const handle = await startAgentServer({
    projectPath: options.projectPath ?? FIXTURE, port: 0, token, storePath: path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`),
    env: { ...inherited, SERVE_FIXTURE_MEMORY: memoryFile, ...options.env },
    ...(policies ? { contextRepairPolicies: { recordStore, contextStore } } : {})
  });
  handles.push(handle);
  return async () => {
    const run = await new StudioClient({ baseUrl: handle.url, token }).run({ entry: "advise", input: QUESTION });
    expect(run.status, JSON.stringify(run)).toBe("succeeded");
    return JSON.stringify(run.output);
  };
}

describe("omega serve applies promoted context repair policies to a project's runs", { timeout: 120_000 }, () => {
  it("without the stores the advisor recalls its top record; with them it gets the two the policy pins", async () => {
    const plain = await serveAndAsk(false);
    expect(plain).toContain("Refunds take 5 days to arrive.");
    expect(plain).not.toContain("manager approval");
    const shaped = await serveAndAsk(true);
    expect(shaped).toContain("Refunds take 5 days to arrive.");
    expect(shaped).toContain("Refunds above 500 USD take a manager approval.");
  });

  // R1-core-runtime-b verify HIGH-1: `omega context repair-policy-retire` runs in another process; a server that is
  // already running must stop applying the policy from its next run, and apply it again once it is promoted again.
  it("a retire, then a re-promotion, saved by another store instance reach the running server's next runs", async () => {
    const ask = await serve(true);
    // Past a file store's 2 s window for a just-changed file: the first read keeps the file's signature, so only
    // the retire's change makes the worker read the file again.
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    expect(await ask()).toContain("manager approval");
    await retireContextRepairPolicy(new FileContextRepairPolicyStore(recordStore), { policyRecordId: policy.id, actorId: "ops" });
    const afterRetire = await ask();
    expect(afterRetire).toContain("Refunds take 5 days to arrive.");
    expect(afterRetire).not.toContain("manager approval");
    await new FileContextRepairPolicyStore(recordStore).promote(policy.id, { reviewerId: "ops" });
    expect(await ask()).toContain("manager approval");
  });
  it("applies the project's .omega/context-repair-policy-records.json with no flag, and none when OMEGA_STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE is empty", async () => {
    // Inside packages/agent-server so the copied fixture still resolves @omega/core.
    const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
    await mkdir(SCRATCH, { recursive: true });
    const root = await mkdtemp(path.join(SCRATCH, "serve-repair-default-"));
    try {
      await cp(FIXTURE, root, { recursive: true });
      await mkdir(path.join(root, ".omega"), { recursive: true });
      await copyFile(recordStore, path.join(root, ".omega", "context-repair-policy-records.json"));
      await copyFile(contextStore, path.join(root, ".omega", "contexts.json"));
      const applied = await (await serve(false, { projectPath: root }))();
      expect(applied).toContain("Refunds above 500 USD take a manager approval.");
      const off = await (await serve(false, { projectPath: root, env: { OMEGA_STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE: "" } }))();
      expect(off).toContain("Refunds take 5 days to arrive.");
      expect(off).not.toContain("manager approval");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("a malformed .omega/context-repair-policy-records.json leaves runs working without policies and says so once", async () => {
    const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
    await mkdir(SCRATCH, { recursive: true });
    const root = await mkdtemp(path.join(SCRATCH, "serve-repair-malformed-"));
    const written: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
      written.push(String(chunk));
      return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as never);
    try {
      await cp(FIXTURE, root, { recursive: true });
      await mkdir(path.join(root, ".omega"), { recursive: true });
      await writeFile(path.join(root, ".omega", "context-repair-policy-records.json"), "{");
      await copyFile(contextStore, path.join(root, ".omega", "contexts.json"));
      const ask = await serve(false, { projectPath: root });
      const first = await ask();
      expect(first).toContain("Refunds take 5 days to arrive.");
      expect(first).not.toContain("manager approval");
      expect(await ask()).toContain("Refunds take 5 days to arrive.");
      const lines = written.join("").split("\n").filter((line) => line.startsWith("Context repair policy records at "));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^Context repair policy records at \.omega\/context-repair-policy-records\.json could not be read \(.+\); no policy applied\.$/u);
    } finally {
      spy.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
});
