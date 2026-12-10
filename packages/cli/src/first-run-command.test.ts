import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileAgentReleaseRegistry, parseAgentSpec, type SandboxNetworkNoneHostInput } from "@omega/core";
import { describe, expect, it } from "vitest";
import { firstRunCommand, type FirstRunStatusResult } from "./first-run-command.js";
import { initCommand } from "./init-command.js";

// These tests check the checklist and its evidence, not the host: omega init and omega first-run status both get, through
// their host seam, a Linux host where a local sandbox holds network "none". On a host that refuses it (the omega-exec VM),
// the sandbox item is blocked in both (lead ruling 238; first-run-status-recorded-verdict.test.ts covers those hosts).
const HOST_HOLDS_NONE: SandboxNetworkNoneHostInput = {
  platform: "linux",
  probeNamespace: () => ({ ok: true, executable: "/usr/bin/unshare", args: ["--user", "--map-current-user", "--net", "--"] }),
  probeDocker: () => {
    throw new Error("Docker was asked on a host that holds network none");
  }
};

describe("first-run CLI command", () => {
  it("describes evidence as names and refs without a no-secret-storage guarantee", async () => {
    let output = "";
    const code = await firstRunCommand(["--help"], {
      stdout: { write(chunk: string) { output += chunk; } }
    });
    expect(code).toBe(0);
    expect(output).toContain("      Record credential names and run-result references locally. Do not supply secret values as evidence.");
  });

  it("checks generated first-run posture against local starter artifacts", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-first-run-cli-"));
    try {
      const target = path.join(tmp, "proof-desk");
      await runInitCommand([
        target,
        "--name",
        "Proof Desk",
        "--brief",
        "Build an enterprise support agent with approval gates, trace review, evals, and release evidence.",
        "--json"
      ]);

      const status = await runFirstRunCommand(["status", "--dir", target, "--json"]);

      expect(status.code).toBe(0);
      expect(status.output).toMatchObject({
        action: "first-run.status",
        state: "ready",
        // An item is ready only when its check passed: the release packet omega init left to review is not.
        readyItems: 4,
        reviewItems: 1,
        blockedItems: 0,
        totalItems: 5,
        summary: "4 of 5 ready; to review: release packet",
        lifecycle: expect.arrayContaining([
          expect.objectContaining({
            id: "create",
            state: "ready",
            itemIds: ["trace-path"]
          }),
          expect.objectContaining({
            id: "ship",
            state: "ready",
            itemIds: ["release-packet"]
          })
        ]),
        frameworkCheck: {
          passed: true
        }
      });
      expect(status.output.artifacts.map((artifact) => artifact.id)).toEqual([
        "first-run",
        "evidence",
        "agent",
        "workflow",
        "eval",
        "simulation",
        "framework"
      ]);
      expect(status.output.items.find((item) => item.id === "model-credential")).toMatchObject({
        state: "complete"
      });
      expect(status.output.items.find((item) => item.id === "release-packet")).toMatchObject({
        state: "ready"
      });
      expect(status.output.lifecycle.map((stage) => stage.id)).toEqual([
        "create",
        "connect",
        "prove",
        "operate",
        "learn",
        "ship"
      ]);
      expect(status.output.nextCommand).toContain("validate --spec omega.agent.json");

      const requireComplete = await runFirstRunCommand(["status", "--dir", target, "--json", "--require-complete"]);
      expect(requireComplete.code).toBe(1);
      expect(requireComplete.output.state).toBe("ready");

      // Evidence that really exists locally: a workflow run in the workflow run store (matched by its
      // trace id), eval and simulation result files, and a release in the release store.
      await writeFile(path.join(target, ".omega/workflow-runs.json"), `${JSON.stringify([{
        id: "wfrun_cli_1",
        workflowId: "proof-desk-workflow",
        traceId: "trace_cli_1",
        status: "succeeded",
        createdAt: "2026-09-23T00:00:00.000Z",
        updatedAt: "2026-09-23T00:00:00.000Z",
        workflow: { id: "proof-desk-workflow" },
        input: "hello",
        run: { steps: [], checkpoints: [] },
        streamEvents: []
      }], null, 2)}\n`, "utf8");
      await mkdir(path.join(target, ".omega/results"), { recursive: true });
      await writeFile(path.join(target, ".omega/results/eval_cli_1.json"), "{\"passed\":true}\n", "utf8");
      await writeFile(path.join(target, ".omega/results/simulation_cli_1.json"), "{\"passed\":true}\n", "utf8");
      const release = await new FileAgentReleaseRegistry(path.join(target, ".omega/releases.json")).createRelease({
        agent: parseAgentSpec(JSON.parse(await readFile(path.join(target, "omega.agent.json"), "utf8")))
      });
      const evalRef = ".omega/results/eval_cli_1.json";
      const simulationRef = ".omega/results/simulation_cli_1.json";

      const evidenceUpdate = await runFirstRunEvidenceCommand([
        "evidence",
        "--dir",
        target,
        "--workflow-run",
        "trace_cli_1",
        "--eval-result",
        evalRef,
        "--simulation-result",
        simulationRef,
        "--release",
        release.id,
        "--json"
      ]);
      expect(evidenceUpdate.code).toBe(0);
      expect(evidenceUpdate.output).toMatchObject({
        action: "first-run.evidence",
        attached: {
          receiptRefs: ["trace_cli_1", evalRef, simulationRef, release.id]
        }
      });
      const withEvidence = await runFirstRunCommand(["status", "--dir", target, "--json"]);
      expect(withEvidence.output).toMatchObject({
        state: "in_progress",
        receipts: {
          workflowRun: { passed: true, status: "complete", ref: "trace_cli_1", evidenceRefs: ["trace_cli_1"] },
          evalResult: { passed: true, status: "complete", ref: evalRef, evidenceRefs: [evalRef] },
          simulationResult: { passed: true, status: "complete", ref: simulationRef, evidenceRefs: [simulationRef] },
          release: { passed: true, status: "complete", ref: release.id, evidenceRefs: [release.id] }
        }
      });
      expect(withEvidence.output.items.find((item) => item.id === "trace-path")).toMatchObject({
        state: "complete",
        receiptRefs: ["trace_cli_1"]
      });
      expect(withEvidence.output.items.find((item) => item.id === "proof-gates")).toMatchObject({
        state: "complete",
        receiptRefs: expect.arrayContaining([evalRef, simulationRef])
      });
      expect(withEvidence.output.lifecycle.find((stage) => stage.id === "ship")).toMatchObject({
        state: "complete",
        receiptRefs: [release.id]
      });

      const readme = await readFile(path.join(target, "README.md"), "utf8");
      expect(readme).toContain("omega first-run status --json");
      expect(readme).toContain(".omega/first-run-evidence.json");
      const agents = await readFile(path.join(target, "AGENTS.md"), "utf8");
      expect(agents).toContain("omega first-run status --json");
      expect(agents).toContain(".omega/first-run-evidence.json");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("blocks first-run status when a non-local model credential is missing", async () => {
    const priorCredential = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-first-run-credential-"));
    try {
      const target = path.join(tmp, "external-model");
      await runInitCommand([
        target,
        "--name",
        "External Model",
        "--model",
        "openai:gpt-4o-mini",
        "--brief",
        "Build a governed agent that uses a hosted model.",
        "--json"
      ]);

      const status = await runFirstRunCommand(["status", "--dir", target, "--json"]);

      expect(status.code).toBe(1);
      expect(status.output).toMatchObject({
        state: "blocked",
        blockedItems: 1
      });
      expect(status.output.items.find((item) => item.id === "model-credential")).toMatchObject({
        state: "blocked",
        missing: ["OPENAI_API_KEY environment value or availability proof"]
      });
      const credentialUpdate = await runFirstRunEvidenceCommand([
        "evidence",
        "--dir",
        target,
        "--secret",
        "OPENAI_API_KEY",
        "--json"
      ]);
      expect(credentialUpdate.output.evidence.availableSecrets).toContain("OPENAI_API_KEY");
      const unblocked = await runFirstRunCommand(["status", "--dir", target, "--json"]);
      expect(unblocked.code).toBe(0);
      expect(unblocked.output.items.find((item) => item.id === "model-credential")).toMatchObject({
        state: "complete",
        checks: ["OPENAI_API_KEY availability recorded"]
      });
    } finally {
      if (priorCredential === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = priorCredential;
      }
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("first-run evidence resolves refs; status outside a scaffold (F-038)", () => {
  it("records refs that exist nowhere locally as unverified, passed:false, and does not complete the checklist", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-first-run-fake-ref-"));
    try {
      const target = path.join(tmp, "demo");
      await runInitCommand([target, "--name", "Demo", "--brief", "Build a support agent with evals.", "--json"]);

      const evidenceUpdate = await runFirstRunEvidenceCommand([
        "evidence",
        "--dir",
        target,
        "--workflow-run",
        "trace_does_not_exist",
        "--eval-result",
        "eval_does_not_exist",
        "--simulation-result",
        "sim_does_not_exist",
        "--release",
        "release_does_not_exist",
        "--json"
      ]);
      expect(evidenceUpdate.code).toBe(0);
      const receipts = (evidenceUpdate.output as unknown as {
        readonly evidence: { readonly receipts: Record<string, { readonly passed: boolean; readonly status?: string; readonly evidenceRefs: readonly string[] }> };
      }).evidence.receipts;
      expect(receipts.evalResult).toMatchObject({ passed: false, status: "unverified", evidenceRefs: ["eval_does_not_exist"] });
      expect(receipts.workflowRun).toMatchObject({ passed: false, status: "unverified" });
      expect(receipts.simulationResult).toMatchObject({ passed: false, status: "unverified" });
      expect(receipts.release).toMatchObject({ passed: false, status: "unverified" });

      // A directory is not a result file: `.` and `.omega` exist but must not verify anything.
      const directoryRefs = await runFirstRunEvidenceCommand(["evidence", "--dir", target, "--simulation-result", ".", "--release", ".omega", "--json"]);
      const directoryReceipts = (directoryRefs.output as unknown as {
        readonly evidence: { readonly receipts: Record<string, { readonly passed: boolean; readonly status?: string }> };
      }).evidence.receipts;
      expect(directoryReceipts.simulationResult).toMatchObject({ passed: false, status: "unverified" });
      expect(directoryReceipts.release).toMatchObject({ passed: false, status: "unverified" });

      let text = "";
      expect(await firstRunCommand(["evidence", "--dir", target, "--eval-result", "eval_still_missing"], { stdout: { write(chunk: string) { text += chunk; } } })).toBe(0);
      expect(text).toContain("evalResult: unverified - not found locally: eval_does_not_exist, eval_still_missing");

      const status = await runFirstRunCommand(["status", "--dir", target, "--json"]);
      expect(status.output.state).not.toBe("complete");
      expect(status.output.items.find((item) => item.id === "trace-path")?.state).not.toBe("complete");
      expect(status.output.items.find((item) => item.id === "proof-gates")?.state).not.toBe("complete");
      expect(status.output.lifecycle.find((stage) => stage.id === "ship")?.state).not.toBe("complete");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("explains a directory that omega init did not create instead of printing a raw ENOENT", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-first-run-not-scaffold-"));
    try {
      let stdoutText = "";
      let stderrText = "";
      const io = {
        stdout: { write(chunk: string) { stdoutText += chunk; } },
        stderr: { write(chunk: string) { stderrText += chunk; } }
      };
      const code = await firstRunCommand(["status", "--dir", tmp], io);
      expect(code).toBe(1);
      const text = `${stdoutText}${stderrText}`;
      expect(text).not.toContain("ENOENT");
      expect(text).toContain(".omega/first-run.json");
      expect(text).toContain("omega init");

      stdoutText = "";
      stderrText = "";
      const jsonCode = await firstRunCommand(["status", "--dir", tmp, "--json"], io);
      expect(jsonCode).toBe(1);
      expect(JSON.parse(stdoutText)).toMatchObject({ action: "first-run.status", ok: false, reason: "first_run_missing" });
      expect(stdoutText).not.toContain("ENOENT");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function runInitCommand(args: readonly string[]): Promise<void> {
  const io = captureIo();
  const code = await initCommand(args, io);
  expect(code).toBe(0);
}

async function runFirstRunCommand(args: readonly string[]): Promise<{
  readonly code: number;
  readonly output: FirstRunStatusResult;
}> {
  const io = captureIo();
  const code = await firstRunCommand(args, io);
  return {
    code,
    output: JSON.parse(io.stdoutText) as FirstRunStatusResult
  };
}

async function runFirstRunEvidenceCommand(args: readonly string[]): Promise<{
  readonly code: number;
  readonly output: {
    readonly action: "first-run.evidence";
    readonly evidence: {
      readonly availableSecrets: readonly string[];
    };
    readonly attached: {
      readonly receiptRefs?: readonly string[];
    };
  };
}> {
  const io = captureIo();
  const code = await firstRunCommand(args, io);
  return {
    code,
    output: JSON.parse(io.stdoutText) as {
      readonly action: "first-run.evidence";
      readonly evidence: {
        readonly availableSecrets: readonly string[];
      };
      readonly attached: {
        readonly receiptRefs?: readonly string[];
      };
    }
  };
}

function captureIo(): {
  readonly stdoutText: string;
  readonly stdout: { write(chunk: string): void };
  readonly sandboxNetworkHost: SandboxNetworkNoneHostInput;
} {
  let stdoutText = "";
  return {
    get stdoutText() {
      return stdoutText;
    },
    stdout: {
      write(chunk: string) {
        stdoutText += chunk;
      }
    },
    sandboxNetworkHost: HOST_HOLDS_NONE
  };
}
