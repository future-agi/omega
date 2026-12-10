// The graph provider as a separate process that crashes. Omega reads the provider's manifest over
// HTTP, starts a run that stops at an approval, and the provider process is killed with SIGKILL.
// A new process on the same run store records the approval and resumes the run once.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/workflow-providers/provider-process.ts
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FileWorkflowRunStore,
  dispatchOmegaRuntimeAdapterBridge,
  type OmegaRuntimeAdapterManifest
} from "@omega/core";
import { submitOmegaGraphWorkflowApproval } from "@omega/workflow-graph-provider";

const SERVER = fileURLToPath(new URL("./provider-server.ts", import.meta.url));

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function startProvider(port: number, store: string, token: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["--import", "tsx", SERVER], {
    env: { PATH: process.env.PATH ?? "", PORT: String(port), STORE: store, PROVIDER_TOKEN: token, OMEGA_STORE_KEY: process.env.OMEGA_STORE_KEY },
    stdio: ["ignore", "pipe", "inherit"]
  });
  const [line] = (await once(child.stdout!, "data")) as [Buffer];
  if (!line.toString("utf8").startsWith("ready ")) throw new Error(`provider said: ${line}`);
  return child;
}

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-provider-"));
  const store = join(dir, "runs");
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const token = randomBytes(32).toString("hex");
  const headers = { authorization: `Bearer ${token}` };
  try {
    const first = await startProvider(port, store, token);
    const manifest = (await (await fetch(`${base}/manifest`)).json()) as OmegaRuntimeAdapterManifest; // (1)
    console.log(`manifest: ${manifest.id}, ${manifest.capabilities.join(", ")}`);
    const job = {
      operation: "workflow_run" as const,
      objective: "Draft the 2.4 notes",
      input: "Sync is twice as fast.",
      conversationId: "release-2.4"
    };
    const run = await dispatchOmegaRuntimeAdapterBridge(manifest, job, { headers }); // (2)
    const waiting = run.invocation;
    const meta = waiting.metadata?.responseMetadata as { terminalCheckpointId: string; waitingNodeIds: string[] };
    console.log(`run in process 1: ${waiting.status} at ${meta.waitingNodeIds.join(", ")}`);

    first.kill("SIGKILL"); // (3)
    await once(first, "exit");
    console.log(`process 1 killed: ${first.signalCode}`);

    const second = await startProvider(port, store, token); // (4)
    try {
      const approval = await submitOmegaGraphWorkflowApproval(manifest, { // (5)
        invocationId: waiting.id,
        approvalId: "publish",
        approved: true,
        approver: "ana@example.com",
        reason: "Reviewed"
      }, { headers });
      console.log(`approval recorded in process 2: ${approval.approvalId} by ${approval.approver}`);
      const resume = {
        operation: "workflow_resume" as const,
        objective: "Publish after review",
        conversationId: "release-2.4",
        metadata: { previousInvocationId: waiting.id, checkpointId: meta.terminalCheckpointId }
      };
      const done = (await dispatchOmegaRuntimeAdapterBridge(manifest, resume, { headers })).invocation;
      console.log(`resume in process 2: ${done.status}: ${done.output}`);
      const again = (await dispatchOmegaRuntimeAdapterBridge(manifest, resume, { headers })).invocation;
      console.log(`second resume: ${again.status}`);
      const records = await new FileWorkflowRunStore(store).list();
      console.log(`run store: ${records.map((record) => record.status).join(", ")}`);
      return { manifest, waiting, done, again, records };
    } finally {
      second.kill();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
