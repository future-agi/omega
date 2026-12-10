import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createOmegaCodeWorkerAdapterManifest } from "./index.js";
import { codeWorkerAdapterKitCli, runCodeWorkerAdapterKitExport } from "./cli.js";

describe("omega-code-worker-adapter-kit cli", () => {
  it("creates a code-worker manifest from flags", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-code-worker-adapter-manifest-"));
    let stdout = "";
    const code = await codeWorkerAdapterKitCli([
      "manifest",
      "--adapter-id",
      "code-worker:cli-manifest",
      "--name",
      "CLI Manifest Worker",
      "--command",
      "worker-cli",
      "--arg",
      "exec",
      "--task-delivery",
      "args",
      "--task-arg-flag",
      "--task",
      "--capability",
      "code_edit",
      "--out",
      "manifest.json",
      "--json"
    ], {
      cwd: dir,
      env: {},
      stdout: {
        write(chunk: string) {
          stdout += chunk;
        }
      }
    });

    expect(code).toBe(0);
    const payload = JSON.parse(stdout) as { readonly manifest: { readonly adapterId: string; readonly runtimeKind: string } };
    expect(payload.manifest).toMatchObject({
      adapterId: "code-worker:cli-manifest",
      runtimeKind: "code_worker"
    });
    expect(JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8"))).toMatchObject({
      protocol: "omega-delegated-worker-adapter-manifest/v0",
      adapterId: "code-worker:cli-manifest",
      evidenceContract: expect.objectContaining({
        expectedEvidence: expect.arrayContaining(["omega-delegated-worker-supervisor-pool-eval/v0"])
      })
    });
  });

  it("runs a manifest through the kit and writes result artifacts", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-code-worker-adapter-kit-"));
    const manifest = createOmegaCodeWorkerAdapterManifest({
      adapterId: "code-worker:cli-kit",
      createdAt: "2026-06-01T13:04:00.000Z",
      name: "CLI Kit Worker",
      command: "worker-cli"
    });
    await writeFile(path.join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    let stdout = "";
    const code = await codeWorkerAdapterKitCli([
      "run",
      "manifest.json",
      "--delegated-work-record-id",
      "delegated-work-record-cli",
      "--worker-pool-record-id",
      "worker-pool-record-cli",
      "--worker-pool-eval-record-id",
      "worker-pool-eval-record-cli",
      "--out",
      "kit.json",
      "--summary-out",
      "summary.json",
      "--json"
    ], {
      cwd: dir,
      env: {},
      stdout: {
        write(chunk: string) {
          stdout += chunk;
        }
      }
    });

    expect(code).toBe(0);
    const payload = JSON.parse(stdout) as {
      readonly action: string;
      readonly status: string;
      readonly ready: boolean;
      readonly files: Record<string, string>;
    };
    expect(payload).toMatchObject({
      action: "code-worker-adapter-kit.run",
      status: "passed",
      ready: true,
      files: {
        result: "kit.json",
        summary: "summary.json"
      }
    });
    expect(JSON.parse(await readFile(path.join(dir, "kit.json"), "utf8"))).toMatchObject({
      protocol: "omega-code-worker-adapter-kit/v0",
      adapterId: "code-worker:cli-kit",
      status: "passed",
      evidence: expect.objectContaining({
        workerPoolEvalRecordId: "worker-pool-eval-record-cli"
      })
    });
  });

  it("runs exported kit options without storing redaction secrets", async () => {
    const result = await runCodeWorkerAdapterKitExport(() => ({
      generatedAt: "2026-06-01T13:05:00.000Z",
      manifestInput: {
        adapterId: "code-worker:exported",
        command: "worker-cli"
      },
      evidence: {
        delegatedWorkRecordIds: ["delegated-work-record-exported"],
        workerPoolRecordId: "worker-pool-record-exported",
        workerPoolEvalRecordId: "worker-pool-eval-record-exported"
      }
    }), {
      args: ["--redaction-secret", "cli-redaction-secret"],
      cwd: process.cwd(),
      env: {}
    });

    expect(result.status).toBe("passed");
    expect(result.ready).toBe(true);
    expect(JSON.stringify(result)).not.toContain("cli-redaction-secret");
  });

  it("creates a terminal worker profile with runtime and adapter outputs", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-terminal-worker-profile-"));
    let stdout = "";
    const code = await codeWorkerAdapterKitCli([
      "terminal-profile",
      "--profile-id",
      "terminal-worker-profile:cli",
      "--runtime-id",
      "worker-runtime:cli-terminal",
      "--adapter-id",
      "worker-adapter:cli-terminal",
      "--name",
      "CLI Terminal Worker",
      "--command",
      "omega-terminal-worker",
      "--arg",
      "chat",
      "--task-delivery",
      "args",
      "--task-arg-flag",
      "--task",
      "--role",
      "implementer",
      "--capability",
      "code_edit",
      "--event-prefix",
      "OMEGA_TURN",
      "--out",
      "terminal-profile.json",
      "--runtime-out",
      "runtime-contract.json",
      "--manifest-out",
      "adapter-manifest.json",
      "--summary-out",
      "summary.json",
      "--json"
    ], {
      cwd: dir,
      env: {},
      stdout: {
        write(chunk: string) {
          stdout += chunk;
        }
      }
    });

    expect(code).toBe(0);
    const payload = JSON.parse(stdout) as {
      readonly action: string;
      readonly profileId: string;
      readonly runtimeId: string;
      readonly adapterId: string;
      readonly files: Record<string, string>;
      readonly profile: { readonly protocol: string; readonly requiredEvidence: readonly string[] };
    };
    expect(payload).toMatchObject({
      action: "code-worker-adapter-kit.terminal-profile",
      profileId: "terminal-worker-profile:cli",
      runtimeId: "worker-runtime:cli-terminal",
      adapterId: "worker-adapter:cli-terminal",
      files: {
        profile: "terminal-profile.json",
        runtime: "runtime-contract.json",
        manifest: "adapter-manifest.json",
        summary: "summary.json"
      }
    });
    expect(payload.profile.requiredEvidence).toEqual(expect.arrayContaining([
      "omega-worker-runtime-contract/v0",
      "omega-worker-runtime-session/v0",
      "omega-worker-command-approval/v0",
      "omega-worker-patch-capture/v0",
      "omega-interactive-worker-transcript-compaction/v0",
      "omega-main-worker-negotiation/v0"
    ]));
    expect(JSON.parse(await readFile(path.join(dir, "runtime-contract.json"), "utf8"))).toMatchObject({
      protocol: "omega-worker-runtime-contract/v0",
      runtimeId: "worker-runtime:cli-terminal",
      mode: "interactive_terminal",
      eventPrefixes: ["OMEGA_TURN"]
    });
    expect(JSON.parse(await readFile(path.join(dir, "adapter-manifest.json"), "utf8"))).toMatchObject({
      protocol: "omega-delegated-worker-adapter-manifest/v0",
      adapterId: "worker-adapter:cli-terminal",
      mode: "interactive_terminal",
      evidenceContract: expect.objectContaining({
        expectedEvidence: expect.arrayContaining(["omega-worker-patch-capture/v0"])
      })
    });
    expect(JSON.parse(await readFile(path.join(dir, "summary.json"), "utf8"))).toMatchObject({
      patchCaptureRequired: true,
      transcriptCompactionRequired: true,
      negotiationRequired: true,
      mailboxRequired: true
    });
  });
});
