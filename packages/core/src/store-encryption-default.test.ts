import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  DurableRunController,
  EchoModelProvider,
  FileDurableRunStore,
  FilePermissionStore,
  FileSubagentSessionStore,
  FileWorkflowRunStore,
  InMemoryPermissionStore,
  OmegaRuntime,
  PermissionController,
  ProviderRegistry,
  type AgentSpec,
  type AgentWorkflow,
  type RuntimeContext,
  type ToolApprovalRequest
} from "./index.js";

// KI #54: the run, session and approval file stores encrypt at rest by default. Keys are made at run time
// (never a literal); each test points OMEGA_HOME at its own directory and restores the environment after.

const workflow: AgentWorkflow = {
  id: "encrypted-workflow",
  name: "Encrypted Workflow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "agent", kind: "agent", config: { agent: { id: "inline", name: "Inline", instructions: "Echo.", model: "echo" } } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.agent.content" } }
  ],
  edges: [
    { id: "input-agent", source: "input", target: "agent" },
    { id: "agent-final", source: "agent", target: "final" }
  ]
};

const agent: AgentSpec = { id: "encrypted-agent", name: "Encrypted Agent", instructions: "Echo.", model: "echo" };

const context: RuntimeContext = {
  runId: "run_1",
  traceId: "trace_1",
  agent,
  sessionId: "session_1",
  userId: "user_1",
  workspaceId: "workspace_1"
};

function approvalRequest(marker: string): ToolApprovalRequest {
  return {
    id: "approval_call_1",
    toolName: "notification_send",
    callId: "call_1",
    arguments: { title: "Omega", body: marker },
    reason: "Notification send requires permission.",
    risk: "medium"
  };
}

function runtime(): OmegaRuntime {
  return new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
}

const newKey = (): string => randomBytes(32).toString("base64");
const marker = (): string => `ki54-marker-${randomBytes(8).toString("hex")}`;

const ENV_NAMES = ["OMEGA_HOME", "OMEGA_STORE_KEY", "OMEGA_STORE_ENCRYPTION"] as const;
let saved: Record<string, string | undefined> = {};
let home = "";
let workspace = "";

beforeEach(async () => {
  saved = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));
  home = await mkdtemp(path.join(tmpdir(), "omega-ki54-home-"));
  workspace = await mkdtemp(path.join(tmpdir(), "omega-ki54-workspace-"));
  process.env.OMEGA_HOME = home;
  process.env.OMEGA_STORE_KEY = newKey();
  delete process.env.OMEGA_STORE_ENCRYPTION;
});

afterEach(async () => {
  for (const name of ENV_NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  await rm(home, { recursive: true, force: true });
  await rm(workspace, { recursive: true, force: true });
});

async function saveWorkflowRun(store: FileWorkflowRunStore, input: string): Promise<string> {
  const runInput = { input };
  const run = await new AgentWorkflowRunner({ runtime: runtime() }).run(workflow, runInput);
  await store.save({ workflow, input: runInput, run });
  return run.id;
}

function expectNotPlainText(raw: string, secret: string): void {
  expect(raw).not.toContain(secret);
  expect(() => JSON.parse(raw)).toThrow();
}

describe("KI #54: run, session and approval stores are encrypted at rest by default", () => {
  it("a workflow run saved with no option is not readable as plain text on disk", async () => {
    const file = path.join(workspace, ".omega", "workflow-runs.json");
    const secret = marker();
    const id = await saveWorkflowRun(new FileWorkflowRunStore(file), secret);

    expectNotPlainText(await readFile(file, "utf8"), secret);
    expect((await new FileWorkflowRunStore(file).get(id))?.input.input).toBe(secret);
  });

  it("a durable run saved with no option is not readable as plain text on disk", async () => {
    const file = path.join(workspace, ".omega", "runs.json");
    const secret = marker();
    const record = await new DurableRunController({ store: new FileDurableRunStore(file), runtime: runtime() })
      .start(agent, { input: secret });

    expectNotPlainText(await readFile(file, "utf8"), secret);
    expect((await new FileDurableRunStore(file).get(record.id))?.output?.content).toBe(`Echo: ${secret}`);
  });

  it("a subagent session saved with no option is not readable as plain text on disk", async () => {
    const file = path.join(workspace, ".omega", "subagent-sessions.json");
    const secret = marker();
    await new FileSubagentSessionStore(file).save({
      id: "subagent_session_ki54",
      task: secret,
      profileId: "profile",
      profileName: "Profile",
      runtime: "shell",
      status: "succeeded",
      createdAt: "2026-11-20T00:00:00.000Z",
      updatedAt: "2026-11-20T00:00:01.000Z",
      budget: { maxDurationMs: 1000 }
    });

    expectNotPlainText(await readFile(file, "utf8"), secret);
    expect((await new FileSubagentSessionStore(file).get("subagent_session_ki54"))?.task).toBe(secret);
  });

  it("an approval request's tool arguments are not readable as plain text on disk", async () => {
    const file = path.join(workspace, ".omega", "tool-permissions.json");
    const secret = marker();
    const request = await new PermissionController(new InMemoryPermissionStore()).requestFromToolApproval(approvalRequest(secret), context);
    await new FilePermissionStore(file).createRequest(request);

    expectNotPlainText(await readFile(file, "utf8"), secret);
    expect(JSON.stringify((await new FilePermissionStore(file).getRequest(request.id))?.arguments)).toContain(secret);
  });

  it("an existing plain-text store is read, then migrated to encrypted on its next write", async () => {
    const file = path.join(workspace, ".omega", "workflow-runs.json");
    const first = marker();
    process.env.OMEGA_STORE_ENCRYPTION = "off";
    const firstId = await saveWorkflowRun(new FileWorkflowRunStore(file), first);
    expect(JSON.parse(await readFile(file, "utf8"))).toHaveLength(1);

    delete process.env.OMEGA_STORE_ENCRYPTION;
    const store = new FileWorkflowRunStore(file);
    expect((await store.get(firstId))?.input.input).toBe(first);
    const second = marker();
    const secondId = await saveWorkflowRun(store, second);

    const raw = await readFile(file, "utf8");
    expectNotPlainText(raw, first);
    expect(raw).not.toContain(second);
    expect((await store.list()).map((record) => record.id).sort()).toEqual([firstId, secondId].sort());
  });

  it("a store written with another key fails closed with StoreKeyError and leaves the file unchanged", async () => {
    const file = path.join(workspace, ".omega", "workflow-runs.json");
    const writtenWith = newKey();
    process.env.OMEGA_STORE_KEY = writtenWith;
    await saveWorkflowRun(new FileWorkflowRunStore(file), marker());
    const before = await readFile(file, "utf8");

    const otherKey = newKey();
    process.env.OMEGA_STORE_KEY = otherKey;
    const store = new FileWorkflowRunStore(file);
    const error = await store.list().then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("StoreKeyError");
    expect((error as { code?: string }).code).toBe("OMEGA_STORE_KEY_MISMATCH");
    expect((error as Error).message).toContain("OMEGA_STORE_KEY");
    expect((error as Error).message).not.toContain(writtenWith);
    expect((error as Error).message).not.toContain(otherKey);

    await expect(saveWorkflowRun(store, marker())).rejects.toMatchObject({ name: "StoreKeyError" });
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("with no operator key, a per-user key file is made 0600 in the Omega home, outside the workspace", async () => {
    delete process.env.OMEGA_STORE_KEY;
    const file = path.join(workspace, ".omega", "workflow-runs.json");
    const secret = marker();
    const id = await saveWorkflowRun(new FileWorkflowRunStore(file), secret);

    const keyFile = path.join(home, "store.key");
    const key = await stat(keyFile);
    expect(key.isFile()).toBe(true);
    if (process.platform !== "win32") expect(key.mode & 0o777).toBe(0o600);
    expect((await readdir(path.join(workspace, ".omega"))).filter((name) => !name.startsWith("workflow-runs.json"))).toEqual([]);
    const keyText = (await readFile(keyFile, "utf8")).trim();
    const raw = await readFile(file, "utf8");
    expect(raw).not.toContain(keyText);
    expectNotPlainText(raw, secret);
    // The same key file opens the store again in a new store object.
    expect((await new FileWorkflowRunStore(file).get(id))?.input.input).toBe(secret);
  });

  it("OMEGA_STORE_ENCRYPTION=off writes plain JSON and still reads an encrypted store", async () => {
    const file = path.join(workspace, ".omega", "workflow-runs.json");
    const encryptedId = await saveWorkflowRun(new FileWorkflowRunStore(file), marker());
    process.env.OMEGA_STORE_ENCRYPTION = "off";
    const store = new FileWorkflowRunStore(file);
    expect((await store.get(encryptedId))).toBeDefined();
    const plainId = await saveWorkflowRun(store, marker());
    const raw = JSON.parse(await readFile(file, "utf8")) as Array<{ id: string }>;
    expect(raw.map((record) => record.id).sort()).toEqual([encryptedId, plainId].sort());
  });
});
