import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runVerifiedTaskTree, type NodeSolver, type DecomposeResult } from "./verified-task-tree.js";
import { executedRealityCertifier } from "./verified-tree-gate-adapter.js";
import type { ExecutePort } from "./executed-reality-gate.js";
import type { ModelProvider, ModelResponse } from "./types.js";

// The point of this test: prove the verified-task-tree is NOT orphaned — its certify port really drives an
// EXECUTED check (a script written to disk, run honoring its shebang, against the node's actual deliverable),
// and the EXECUTED verdict — not a stub return value — is what controls whether the tree verifies or rejects.
// The "verifier model" is a deterministic stub that AUTHORS a real bash check; everything downstream is real:
// real subprocess, real file I/O, real verdict parsing through runExecutedRealityGate, real tree control.

/** A real execute port: write the authored script to a file, mark it executable, run it honoring its shebang. */
const localShebangExecute: ExecutePort = async (script, opts) => {
  const file = join(mkdtempSync(join(tmpdir(), "vtt-exec-")), "check");
  writeFileSync(file, script, { mode: 0o755 });
  const res = spawnSync(file, [], { encoding: "utf8", timeout: opts?.timeoutMs ?? 10_000 });
  return { exitCode: res.status ?? 0, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
};

/** Deterministic stand-in for the verifier agent: authors a REAL bash check that reads the deliverable file. */
const stubVerifier: ModelProvider = {
  id: "stub-verifier",
  supports: ["text"],
  async generate(request): Promise<ModelResponse> {
    const prompt = request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    const path = /FILE:\s*(\S+)/.exec(prompt)?.[1] ?? "/nonexistent";
    const script =
      `#!/usr/bin/env bash\n` +
      `v=$(cat "${path}")\n` +
      `echo "read value=$v"\n` +
      `if [ "$v" -gt 0 ] 2>/dev/null; then echo "REALITY_VERDICT: PASS"; else echo "REALITY_VERDICT: FAIL: $v not positive"; fi\n`;
    return { content: "```bash\n" + script + "```" };
  },
};

// solve materializes the deliverable to disk (as a real producer would); the certifier executes a check on it.
const solve: NodeSolver = async (node) => {
  const val = Number(node.goal.split(":")[1]);
  const path = join(mkdtempSync(join(tmpdir(), "vtt-deliv-")), "value.txt");
  writeFileSync(path, String(val));
  return { output: { path, value: val } };
};

const noDecompose = async (): Promise<DecomposeResult> => ({ subgoals: [] });

const certify = executedRealityCertifier({
  model: stubVerifier,
  execute: localShebangExecute,
  instructionOf: (node) => `The produced integer must be strictly positive. Goal: ${node.goal}`,
  deliverableContextOf: (node) => {
    const o = node.output as { path?: string } | undefined;
    return o?.path !== undefined ? `FILE: ${o.path}` : undefined;
  },
});

describe("verified-tree-gate-adapter (the tree driven by a REAL executed gate, not a stub verdict)", () => {
  it("VERIFIES when the executed check passes — the verdict comes from a real subprocess, not a returned constant", async () => {
    const r = await runVerifiedTaskTree("produce:5", { solve, certify, decompose: noDecompose, maxDepth: 0, maxAttemptsPerNode: 1 });
    expect(r.verified).toBe(true);
    expect(r.root.status).toBe("verified");
    // The adapter does NOT over-claim the strongest strategy: default is conservative "anchor", not "execute".
    expect(r.root.certificateKind).toBe("anchor");
    expect(r.root.evidence).toContain("read value=5"); // the authored check actually ran against the deliverable
  });

  it("records the verifier's TRUE strategy when certificateKindOf is provided (no over-claim)", async () => {
    const certifyExec = executedRealityCertifier({
      model: stubVerifier, execute: localShebangExecute,
      instructionOf: (node) => `positive int; goal ${node.goal}`,
      deliverableContextOf: (node) => { const o = node.output as { path?: string } | undefined; return o?.path !== undefined ? `FILE: ${o.path}` : undefined; },
      certificateKindOf: () => "execute", // this deployment KNOWS the check runs the artifact's real behavior
    });
    const r = await runVerifiedTaskTree("produce:7", { solve, certify: certifyExec, decompose: noDecompose, maxDepth: 0, maxAttemptsPerNode: 1 });
    expect(r.verified).toBe(true);
    expect(r.root.certificateKind).toBe("execute");
  });

  it("preserves the verifier-authored check for downstream diagnostics", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "vtt-deliv-")), "value.txt");
    writeFileSync(path, "5");
    const cert = await certify({
      id: "node-1",
      goal: "produce:5",
      depth: 0,
      attempts: 0,
      status: "pending",
      childIds: [],
      output: { path },
    });
    expect(cert.verdict).toBe("pass");
    expect(cert.authoredCheck).toContain("#!/usr/bin/env bash");
    expect(cert.authoredCheck).toContain("REALITY_VERDICT: PASS");
  });

  it("REJECTS (fail-closed) when the executed check fails — a real FAIL verdict abandons the node", async () => {
    const r = await runVerifiedTaskTree("produce:-3", { solve, certify, decompose: noDecompose, maxDepth: 0, maxAttemptsPerNode: 2, deadRouteThreshold: 1 });
    expect(r.verified).toBe(false);
    expect(r.root.status).toBe("abandoned");
    expect(r.root.evidence).toContain("not positive"); // the rejection came from the executed evidence
  });
});
