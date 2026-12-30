// An `app` exported as an object (`export const app = createOmega(...)`), the form most pages show: its tool calls that
// need approval ask the person using Studio, as an app factory's do. Real /studio/v1 routes, in process, with the
// Studio fixture's `support-tools` entry loaded through the project loader's own entry kind.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOmega, type OmegaApp, type ToolApprovalHandler } from "@omega/core";
import { STUDIO_TESTS_REVIEWER_ID, withStudioToken } from "@omega/studio-protocol";
import {
  app as supportApp,
  OUTBOX_ENV,
  workflow as supportTools,
  WRITES_LOG,
} from "../../fixtures/studio-fixture/entries/support-tools.js";
import { loadWorkflowEntry, selectApp } from "../project/kinds/workflow.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { runInStudioAttempt, takeToolCallApproval } from "./attempt-scope.js";

const TOKEN = "studio_unit_test_token_00000000000000000000";
const NOTE = { note: "Customer asked for a refund.", file: "ticket-42.txt" };
const NO_HANDLER = "Tool approval is required, but no approval handler is configured.";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serve(
  app: unknown,
): Promise<{ readonly server: StudioServerHandle; readonly writes: () => string[] }> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-object-app-"));
  const outbox = path.join(dir, "outbox");
  const previous = process.env[OUTBOX_ENV];
  process.env[OUTBOX_ENV] = outbox;
  const where = "./entries/support-tools.ts#workflow";
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({
    token: TOKEN,
    devStore,
    project: {
      name: "object-app",
      root: process.cwd(),
      source: "manifest",
      secretValues: [],
      entries: [
        {
          id: "support-tools",
          kind: "workflow",
          label: "Support tools",
          source: { module: "./entries/support-tools.ts", export: "workflow" },
          body: loadWorkflowEntry(supportTools, { module: { app }, where }),
        },
      ],
    },
  });
  cleanups.push(async () => {
    await server.close();
    devStore.close();
    rmSync(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env[OUTBOX_ENV];
    else process.env[OUTBOX_ENV] = previous;
  });
  const log = path.join(outbox, WRITES_LOG);
  return {
    server,
    writes: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []),
  };
}

async function call(
  server: StudioServerHandle,
  method: string,
  route: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const response = await fetch(
    server.url + route,
    withStudioToken(TOKEN, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: response.status, body: (await response.json()) as any };
}

async function until(read: () => Promise<any>, done: (value: any) => boolean): Promise<any> {
  const end = Date.now() + 15_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > end) throw new Error(`Timed out: ${JSON.stringify(value).slice(0, 400)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Starts a run in the background; returns its id and the approval it waits on. */
async function waiting(
  server: StudioServerHandle,
): Promise<{ readonly runId: string; readonly approval: any }> {
  const started = await call(
    server,
    "POST",
    "/studio/v1/runs",
    { entry: "support-tools", input: NOTE },
    { prefer: "respond-async" },
  );
  expect(started.status).toBe(202);
  const list = await until(
    () => call(server, "GET", "/studio/v1/approvals"),
    (answer) => answer.body.approvals.length > 0,
  );
  return { runId: started.body.id, approval: list.body.approvals[0] };
}

const ended = (server: StudioServerHandle, runId: string) =>
  until(
    () => call(server, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}`),
    (answer) => answer.body.status !== "running",
  );
const decide = (server: StudioServerHandle, id: string, body: unknown) =>
  call(server, "POST", `/studio/v1/approvals/${encodeURIComponent(id)}/decide`, body);

describe("an app exported as an object asks through Studio", () => {
  for (const [name, app] of [
    ["an object", () => supportApp()],
    ["a function that takes no hooks", () => () => supportApp()],
  ] as const) {
    it(`${name}: a destructive call waits for a person, runs on approve and stays undone on deny`, async () => {
      const { server, writes } = await serve(app());
      const yes = await waiting(server);
      expect(yes.approval).toMatchObject({
        runId: yes.runId,
        kind: "tool",
        status: "pending",
        subject: { tool: "write_file" },
      });
      expect(writes()).toEqual([]);
      expect((await decide(server, yes.approval.id, { decision: "approve" })).status).toBe(200);
      expect((await ended(server, yes.runId)).body.status).toBe("succeeded");
      expect(writes()).toEqual([NOTE.file]);

      const no = await waiting(server);
      expect(
        (await decide(server, no.approval.id, { decision: "deny", reason: "not today" })).status,
      ).toBe(200);
      await ended(server, no.runId);
      expect(writes()).toEqual([NOTE.file]);
    }, 40_000);
  }

  it("keeps the app's own approveTool: nobody is asked and its decision stands", async () => {
    let asked = 0;
    const own: ToolApprovalHandler = async () => {
      asked += 1;
      return { approved: false, reason: "this shop never writes" };
    };
    const app = supportApp({ approveTool: own });
    const { server, writes } = await serve(app);
    expect(app.runtime.approveTool).toBe(own);
    const run = await call(server, "POST", "/studio/v1/runs", {
      entry: "support-tools",
      input: NOTE,
    });
    expect(run.status).toBe(200);
    expect(asked).toBeGreaterThan(0);
    expect((await call(server, "GET", "/studio/v1/approvals")).body.approvals).toEqual([]);
    expect(writes()).toEqual([]);
  }, 40_000);

  it("a test's run still refuses the call: only an app that takes Studio's hooks lets the tests approve it", async () => {
    const { server, writes } = await serve(supportApp());
    expect(
      (await call(server, "POST", "/studio/v1/datasets/tickets/rows", { input: NOTE })).status,
    ).toBe(201);
    const started = await call(server, "POST", "/studio/v1/experiments", {
      dataset: "tickets",
      entry: "support-tools",
      preset: null,
      evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }],
    });
    const done = await until(
      () => call(server, "GET", `/studio/v1/experiments/${encodeURIComponent(started.body.id)}`),
      (answer) => answer.body.status !== "running",
    );
    expect(writes()).toEqual([]);
    const view = await call(
      server,
      "GET",
      `/studio/v1/runs/${encodeURIComponent(done.body.results[0].runId)}`,
    );
    const kept = JSON.stringify(view.body);
    expect(kept).toContain(NO_HANDLER);
    // Nothing kept for the run says that the tests approved a call that was refused.
    expect(kept).not.toContain("every tool call that asks first is approved");
    const runId = encodeURIComponent(done.body.results[0].runId);
    const events = await fetch(
      `${server.url}/studio/v1/runs/${runId}/stream`,
      withStudioToken(TOKEN),
    );
    const log = await events.text();
    expect(log).toContain("studio.end");
    expect(log).not.toContain("every tool call that asks first is approved");
  }, 40_000);

  it("a bare graph's `runtime` export asks the same way, unless it has a handler of its own", () => {
    const { workflow } = supportTools;
    const own: ToolApprovalHandler = () => ({ approved: false });
    const [bare, handled] = [createOmega({}).runtime, createOmega({ approveTool: own }).runtime];
    for (const runtime of [bare, handled])
      loadWorkflowEntry(workflow, { module: { runtime }, where: "./graph.ts#workflow" });
    expect(bare.approveTool).toBeTypeOf("function");
    expect(handled.approveTool).toBe(own);
    // A `runtime` export that is no Omega runtime (a hosting platform's setting) is left alone.
    expect(() =>
      loadWorkflowEntry(workflow, { module: { runtime: "nodejs" }, where: "./graph.ts#workflow" }),
    ).not.toThrow();
  });

  it("a refused test call leaves no approval behind for the call's record", async () => {
    const { runtime } = selectApp(supportApp(), "./agent.ts") as unknown as OmegaApp;
    const asRunBy = (reviewerId: string) =>
      runInStudioAttempt(
        { askTool: async () => ({ approved: true, reviewerId, reason: "yes" }) },
        () => undefined,
        async () => {
          const request = {
            id: "a",
            toolName: "write_file",
            callId: "c",
            arguments: {},
            reason: "why",
          };
          const { approved } = await runtime.approveTool!(request as never, {} as never);
          return { approved, kept: takeToolCallApproval("c") };
        },
      );
    expect(await asRunBy(STUDIO_TESTS_REVIEWER_ID)).toEqual({ approved: false, kept: undefined });
    expect(await asRunBy("priya")).toEqual({
      approved: true,
      kept: { reviewerId: "priya", reason: "yes" },
    });
  });

  it("refuses a call made outside a Studio run", async () => {
    const app = selectApp(supportApp(), "./agent.ts") as unknown as OmegaApp;
    const decision = await app.runtime.approveTool!(
      {
        id: "a",
        toolName: "write_file",
        callId: "c",
        arguments: {},
        reason: "destructive",
      } as never,
      {} as never,
    );
    expect(decision.approved).toBe(false);
  });

  it("an app whose runtime cannot be changed is a load error that says what to export", () => {
    const app = createOmega({});
    Object.freeze(app.runtime);
    expect(() => selectApp(app, "./agent.ts")).toThrow(
      /\(studio\) => createOmega\(\{ \.\.\.studio,/,
    );
  });
});
