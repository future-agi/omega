import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runVerifiedTaskTree, type DecomposeResult, type TaskNode, type CertifyResult } from "./verified-task-tree.js";
import {
  agentNodeSolver, finalText, collaborationDigest,
  subSocietyNodeSolver, llmNodeDecomposer, parseDecompositionReply, createVerifiedSocietySolver,
} from "./verified-tree-society-adapter.js";
import { executedRealityCertifier } from "./verified-tree-gate-adapter.js";
import type { ExecutePort } from "./executed-reality-gate.js";
import type { SocietyRunResult } from "./society-runtime.js";
import type { SocietyCandidate } from "./society-emergence.js";
import type { ModelProvider, ModelRequest, ModelResponse, RunOutput } from "./types.js";

// The bar (same one the gate adapter held, now for the SOLVE port): a worker-produced deliverable → a REAL
// executed certify gate → the tree verdict tracks it — structured as a REPAIR. Attempt 1 produces a WRONG
// deliverable; the real local gate FAILs with evidence; runVerifiedTaskTree threads that evidence back as
// ctx.feedback; attempt 2's agent reads the feedback and produces the RIGHT deliverable; the gate PASSes. This
// proves dispatch (runAgent really ran) + the deliverable bridge (agent text → file the gate reads) + the §11
// localized-repair loop + real executed control — with no live model (stub provider) so it is hermetic.

const lastUserText = (request: ModelRequest): string =>
  [...request.messages].reverse().find((m) => m.role === "user")?.content as string ?? "";

/** Solver stub: attempt 1 (no feedback) emits a WRONG value; once it sees the rejection feedback, it emits a RIGHT one. */
class RepairingSolver implements ModelProvider {
  readonly id = "stub-solver";
  readonly supports = ["text"] as const;
  calls = 0;
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    const sawRejection = /REJECTED/.test(lastUserText(request));
    return { content: sawRejection ? "5" : "-3" };
  }
}

/** Verifier stub: authors a REAL bash check that reads the deliverable file and demands a strictly-positive value. */
const verifier: ModelProvider = {
  id: "stub-verifier",
  supports: ["text"],
  async generate(request): Promise<ModelResponse> {
    const prompt = request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    const path = /FILE:\s*(\S+)/.exec(prompt)?.[1] ?? "/nonexistent";
    const script =
      `#!/usr/bin/env bash\nv=$(cat "${path}")\necho "read value=$v"\n` +
      `if [ "$v" -gt 0 ] 2>/dev/null; then echo "REALITY_VERDICT: PASS"; else echo "REALITY_VERDICT: FAIL: $v not positive"; fi\n`;
    return { content: "```bash\n" + script + "```" };
  },
};

const localShebangExecute: ExecutePort = async (script, opts) => {
  const file = join(mkdtempSync(join(tmpdir(), "vts-exec-")), "check");
  writeFileSync(file, script, { mode: 0o755 });
  const res = spawnSync(file, [], { encoding: "utf8", timeout: opts?.timeoutMs ?? 10_000 });
  return { exitCode: res.status ?? 0, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
};

describe("verified-tree-society-adapter (the tree DRIVEN by a real agent solver, with the repair loop)", () => {
  it("dispatches each node to runAgent, bridges the deliverable to a file, and REPAIRS from the gate's executed evidence", async () => {
    const solver = new RepairingSolver();

    // THE DELIVERABLE BRIDGE: write the agent's final text to a file and return its path (what the certifier reads).
    const solve = agentNodeSolver({
      agentOf: () => ({ name: "Producer", instructions: "Output only the integer.", model: "stub-solver", tools: [] }),
      runAgentOptions: { providers: [solver] },
      deliverableFrom: (output: RunOutput) => {
        const path = join(mkdtempSync(join(tmpdir(), "vts-deliv-")), "value.txt");
        writeFileSync(path, finalText(output).trim());
        return { path, value: Number(finalText(output).trim()) };
      },
    });

    const certify = executedRealityCertifier({
      model: verifier, execute: localShebangExecute,
      instructionOf: () => "The produced integer must be strictly positive.",
      deliverableContextOf: (node) => { const o = node.output as { path?: string } | undefined; return o?.path !== undefined ? `FILE: ${o.path}` : undefined; },
    });

    const r = await runVerifiedTaskTree("Produce a strictly positive integer", {
      solve, certify,
      decompose: async (): Promise<DecomposeResult> => ({ subgoals: [] }),
      maxDepth: 0, maxAttemptsPerNode: 2, deadRouteThreshold: 2, // retry must be allowed for the repair to happen
    });

    expect(r.verified).toBe(true);            // it solved — but only after repairing
    expect(r.root.attempts).toBe(2);          // attempt 1 failed, attempt 2 (fed the evidence) succeeded
    expect(solver.calls).toBe(2);             // runAgent was really dispatched per attempt (not stubbed away)
    expect(r.root.output).toMatchObject({ value: 5 }); // the corrected deliverable
    expect(r.root.evidence).toContain("read value=5"); // the gate executed against the REPAIRED file
  });

  it("COLLABORATION: the default solver surfaces a verified sibling's output to the agent (build-on, not redo)", async () => {
    const captured: string[] = [];
    const recorder: ModelProvider = {
      id: "stub-recorder", supports: ["text"],
      async generate(request): Promise<ModelResponse> { captured.push(lastUserText(request)); return { content: "ok" }; },
    };
    const solve = agentNodeSolver({
      agentOf: () => ({ name: "Worker", instructions: "Do the node.", model: "stub-recorder", tools: [] }),
      runAgentOptions: { providers: [recorder] },
    });
    const verifiedSibling: TaskNode = { id: "a", goal: "compute the shared prefix", depth: 1, status: "verified", attempts: 1, output: { prefix: "PREFIX_RESULT_42" }, childIds: [] };
    const node: TaskNode = { id: "b", goal: "append to the shared prefix", depth: 1, status: "solving", attempts: 0, childIds: [] };
    await solve(node, { siblings: [verifiedSibling] });
    expect(captured[0]).toContain("append to the shared prefix"); // the node's own goal
    expect(captured[0]).toContain("PREFIX_RESULT_42");            // and its verified sibling's output to build on
  });

  it("collaborationDigest surfaces ONLY verified siblings with output (never builds on unverified/abandoned work)", () => {
    const verified: TaskNode = { id: "v", goal: "G", depth: 1, status: "verified", attempts: 1, output: { v: 1 }, childIds: [] };
    const abandoned: TaskNode = { id: "x", goal: "bad", depth: 1, status: "abandoned", attempts: 3, output: { v: 9 }, childIds: [] };
    const digest = collaborationDigest([verified, abandoned]);
    expect(digest).toContain("G");
    expect(digest).not.toContain("bad"); // abandoned sibling excluded
    expect(collaborationDigest([])).toBe(""); // no siblings → no collaboration block
  });
});

describe("the COMMON COMPONENT — society granularity, general decomposer, one-call solver", () => {
  it("subSocietyNodeSolver hands a node to runSociety (team), threading collaboration + repair, mapping the artifact", async () => {
    const calls: Array<{ goal: string }> = [];
    const fakeRun = (async (goal: string) => { calls.push({ goal }); return { mergedArtifact: "TEAM_OUTPUT", status: "completed" } as unknown as SocietyRunResult; }) as unknown as typeof import("./society-runtime.js").runSociety;
    const solve = subSocietyNodeSolver({
      candidatesFor: () => ([] as unknown as SocietyCandidate[]),
      runSocietyImpl: fakeRun,
    });
    const sibling: TaskNode = { id: "a", goal: "prefix step", depth: 1, status: "verified", attempts: 1, output: { p: "SIB_RESULT" }, childIds: [] };
    const node: TaskNode = { id: "b", goal: "main step", depth: 1, status: "solving", attempts: 0, childIds: [] };
    const r = await solve(node, { siblings: [sibling], feedback: "x0 was too high" });
    expect(calls[0]!.goal).toContain("main step");        // the node goal
    expect(calls[0]!.goal).toContain("SIB_RESULT");        // verified-sibling collaboration
    expect(calls[0]!.goal).toContain("x0 was too high");   // prior-attempt repair
    expect(r.output).toMatchObject({ artifact: "TEAM_OUTPUT", status: "completed" });
  });

  it("llmNodeDecomposer asks the model and parses verifiable subgoals; parse is fail-closed on garbage", async () => {
    const model: ModelProvider = {
      id: "decomposer", supports: ["text"],
      async generate(): Promise<ModelResponse> { return { content: '```json\n[{"goal":"step A. Done when: file exists"},{"goal":"step B"}]\n```' }; },
    };
    const decompose = llmNodeDecomposer({ model });
    const r = await decompose({ id: "n", goal: "big task", depth: 0, status: "pending", attempts: 0, childIds: [] });
    expect(r.subgoals.map((s) => s.goal)).toEqual(["step A. Done when: file exists", "step B"]);
    expect(parseDecompositionReply("not json at all", 5).subgoals).toEqual([]); // fail-closed: no invented split
    expect(parseDecompositionReply('garbage [{"goal":"a"}] trailing', 5).subgoals).toEqual([{ goal: "a" }]); // tolerant
  });

  it("createVerifiedSocietySolver bundles tree+memory behind one solve(goal) and verifies end-to-end", async () => {
    const N = (g: string) => Number(g.split(":")[1]);
    const solver = createVerifiedSocietySolver({
      solve: async (node) => ({ output: N(node.goal) }),
      certify: async (node): Promise<CertifyResult> =>
        node.output === N(node.goal) ? { verdict: "pass", evidence: "ok", certificateKind: "formal" } : { verdict: "fail", evidence: "no", certificateKind: "formal" },
      decompose: async (): Promise<DecomposeResult> => ({ subgoals: [] }),
      maxDepth: 0, maxAttemptsPerNode: 1,
    });
    const r = await solver.solve("produce:5");
    expect(r.verified).toBe(true);
    expect(r.root.output).toBe(5);
  });
});
