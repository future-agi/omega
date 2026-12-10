import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { approvalStep, createOmega, defineWorkflow, tool, toolStep } from "@omega/core";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const postgresUrl = process.env.OMEGA_TEST_POSTGRES_URL;
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function openStore(backend: "SQLite" | "Postgres") {
  const fixtures = fileURLToPath(new URL("../../../../.omega/studio-dispatch-mismatch", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(join(fixtures, "case-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const schema = `omega_dispatch_mismatch_${randomUUID().replaceAll("-", "")}`;
  const url = backend === "Postgres" ? postgresUrl : undefined;
  if (url !== undefined) cleanups.push(() => dropPostgresStudioRunStoreSchema(url, schema));
  const external = url === undefined ? undefined : await openStudioRunStoreUrl(url, { schema });
  if (external !== undefined) cleanups.push(() => external.close());
  const devStore = await StudioDevStore.open({ location: join(root, "studio.sqlite"),
    ...(external === undefined ? {} : { runStore: external.store, runs: external.runs }) });
  cleanups.push(() => devStore.close());
  return devStore;
}

describe.each(["SQLite", "Postgres"] as const)("%s approval dispatch", (backend) => {
  it.skipIf(backend === "Postgres" && !postgresUrl)("refuses a mismatched dispatch before executing the approved tool", async () => {
    const devStore = await openStore(backend);
    let toolCalls = 0;
    const publish = tool({ name: "publish", description: "Publish the reviewed release", inputSchema: {}, execute() {
      toolCalls++;
      return "published";
    } });
    const definition = defineWorkflow({ id: "release", name: "Release", steps: [
      approvalStep("review", { approvalId: "release" }), toolStep("publish", publish, { arguments: {} })
    ] });
    const app = createOmega({ autoTracing: false });
    const wrongExecutionId = "mismatched-dispatch";
    let mismatchNextDispatch = true;
    const server = await startStudioServer({ devStore, fixture: {
      definition, workflow: definition.workflow, app: {
        runWorkflow: (workflow, input, options) => app.runWorkflow(workflow, input, options),
        resumeWorkflow: (workflow, input, options) => app.resumeWorkflow(workflow, input, {
          ...options,
          onEvent: async (event) => {
            // Alter only the first root dispatch on its way to Studio. The real runner awaits this
            // event hook, so if Studio accepts it, execution can proceed to the real tool body.
            if (mismatchNextDispatch && event.kind === "workflow.superstep.started" && !event.path?.length) {
              mismatchNextDispatch = false;
              expect(event.workflowRunId).not.toBe(wrongExecutionId);
              await options.onEvent?.({ ...event, workflowRunId: wrongExecutionId });
            } else {
              await options.onEvent?.(event);
            }
          }
        })
      }
    } });
    cleanups.push(() => server.close());
    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    async function startAndReview() {
      const waiting = await client.run({ entry: "release", input: {} });
      expect(waiting.status).toBe("waiting");
      expect(waiting.approvals).toMatchObject([{ nodeId: "review", approvalId: "release" }]);
      return waiting;
    }
    const waiting = await startAndReview();
    expect(toolCalls).toBe(0);
    const response = await client.resume(waiting.id, { checkpointId: waiting.lastCheckpointId!, approval: {
      nodeId: "review", approved: true
    } }).catch((error: unknown) => error);
    expect.soft(response).toMatchObject({ status: 503, code: "run_failed", message: expect.stringContaining(
      `Approval dispatch execution ID does not match the stored execution ID for Studio run ${waiting.id}.`
    ) });
    expect.soft(toolCalls).toBe(0);
    expect(mismatchNextDispatch).toBe(false);
    expect((await devStore.runStore.events.list(waiting.id)).some(({ event }) => event.workflowRunId === wrongExecutionId)).toBe(false);
    expect(await devStore.runStore.index.get(waiting.id)).toMatchObject({ status: "interrupted", input: {
      studioApprovalRecovery: { decisions: { [waiting.approvals![0]!.id]: true } }
    } });

    const control = await startAndReview();
    const succeeded = await client.resume(control.id, { checkpointId: control.lastCheckpointId!, approval: {
      nodeId: "review", approved: true
    } });
    expect(succeeded.status).toBe("succeeded");
    expect(toolCalls).toBe(1);
  }, 20_000);
});
