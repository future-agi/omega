import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  FileDurableRunStore,
  FilePermissionStore,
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

// An encrypted store file opens only in the kind of store it was written for (its path is not bound: a store file can
// be renamed or moved), a plain file in a store that was encrypted is refused, and files from earlier releases (plain,
// or the first encrypted format) still open.
// Keys are made at run time; each test points OMEGA_HOME at its own directory and restores the environment after.

const workflow: AgentWorkflow = {
  id: "binding-workflow",
  name: "Binding Workflow",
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

const agent: AgentSpec = { id: "binding-agent", name: "Binding Agent", instructions: "Echo.", model: "echo" };

const context: RuntimeContext = {
  runId: "run_1",
  traceId: "trace_1",
  agent,
  sessionId: "session_1",
  userId: "user_1",
  workspaceId: "workspace_1"
};

function approvalRequest(marker: string, callId: string): ToolApprovalRequest {
  return {
    id: `approval_${callId}`,
    toolName: "notification_send",
    callId,
    arguments: { title: "Omega", body: marker },
    reason: "Notification send requires permission.",
    risk: "medium"
  };
}

const runtime = (): OmegaRuntime => new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
const newKey = (): string => randomBytes(32).toString("base64");
const marker = (): string => `binding-marker-${randomBytes(8).toString("hex")}`;
const ENCRYPTED_V2 = "omega-encrypted-store v2 ";

const ENV_NAMES = ["OMEGA_HOME", "OMEGA_STORE_KEY", "OMEGA_STORE_ENCRYPTION"] as const;
let saved: Record<string, string | undefined> = {};
let home = "";
let workspace = "";

beforeEach(async () => {
  saved = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));
  home = await mkdtemp(path.join(tmpdir(), "omega-store-binding-home-"));
  workspace = await mkdtemp(path.join(tmpdir(), "omega-store-binding-workspace-"));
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

async function caught(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => undefined, (error: unknown) => error);
}

/** Writes `plain` the way the first encrypted release did: header `omega-encrypted-store v1 aes-256-gcm <kid>`, additional data the header. */
function sealAsFirstRelease(plain: string, keyText: string): string {
  const key = Buffer.from(keyText, "base64");
  const kid = createHash("sha256").update("omega store key id\0").update(key).digest("hex").slice(0, 16);
  const header = `omega-encrypted-store v1 aes-256-gcm ${kid}`;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(header, "utf8"));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `${header}\n${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64")}\n`;
}

describe("encrypted store files are bound to their kind of store", () => {
  it("a sealed file moved to another store fails to open and leaves both stores unchanged", async () => {
    const workflowFile = path.join(workspace, ".omega", "workflow-runs.json");
    const runsFile = path.join(workspace, ".omega", "runs.json");
    const workflowId = await saveWorkflowRun(new FileWorkflowRunStore(workflowFile), marker());
    await new FileDurableRunStore(runsFile).create({ agent, input: { input: marker() }, status: "queued" });

    const workflowBytes = await readFile(workflowFile, "utf8");
    await copyFile(workflowFile, runsFile);
    const runsBytes = await readFile(runsFile, "utf8");

    const runs = new FileDurableRunStore(runsFile);
    expect(await caught(runs.list())).toMatchObject({ name: "StoreKeyError", code: "OMEGA_STORE_CONTEXT_MISMATCH" });
    expect(await caught(runs.create({ agent, input: { input: marker() }, status: "queued" }))).toMatchObject({ name: "StoreKeyError" });
    expect(await readFile(runsFile, "utf8")).toBe(runsBytes);
    expect(await readFile(workflowFile, "utf8")).toBe(workflowBytes);
    expect((await new FileWorkflowRunStore(workflowFile).get(workflowId))?.id).toBe(workflowId);
  });

  it("a file moved to another kind of store whose header is edited to name that kind still fails to decrypt", async () => {
    const workflowFile = path.join(workspace, ".omega", "workflow-runs.json");
    const runsFile = path.join(workspace, ".omega", "runs.json");
    await saveWorkflowRun(new FileWorkflowRunStore(workflowFile), marker());
    const [header, ...rest] = (await readFile(workflowFile, "utf8")).split("\n");
    expect(header?.startsWith(ENCRYPTED_V2)).toBe(true);
    expect(header?.endsWith(" workflow-runs")).toBe(true);
    await mkdir(path.dirname(runsFile), { recursive: true });
    await writeFile(runsFile, [`${header!.slice(0, -" workflow-runs".length)} durable-runs`, ...rest].join("\n"), "utf8");

    expect(await caught(new FileDurableRunStore(runsFile).list())).toMatchObject({ name: "StoreKeyError", code: "OMEGA_STORE_DECRYPT_FAILED" });
  });

  it("a sealed file renamed and moved to another directory opens in a store of the same kind", async () => {
    const file = path.join(workspace, ".omega", "workflow-runs.json");
    const moved = path.join(workspace, "archive", "older-workflow-runs.json");
    const id = await saveWorkflowRun(new FileWorkflowRunStore(file), marker());
    await mkdir(path.dirname(moved), { recursive: true });
    await rename(file, moved);

    const store = new FileWorkflowRunStore(moved);
    expect((await store.get(id))?.id).toBe(id);
    const laterId = await saveWorkflowRun(store, marker());
    expect((await new FileWorkflowRunStore(moved).list()).map((record) => record.id).sort()).toEqual([id, laterId].sort());
  });

  it("a plain JSON file in a store that holds encrypted files is refused", async () => {
    const file = path.join(workspace, ".omega", "tool-permissions.json");
    const controller = new PermissionController(new InMemoryPermissionStore());
    const sealedRequest = await controller.requestFromToolApproval(approvalRequest(marker(), "call_sealed"), context);
    await new FilePermissionStore(file).createRequest(sealedRequest);

    // A plain store file of the same kind, written as an earlier release (or OMEGA_STORE_ENCRYPTION=off) writes it.
    const plainFile = path.join(workspace, "elsewhere", "tool-permissions.json");
    process.env.OMEGA_STORE_ENCRYPTION = "off";
    const plainRequest = await controller.requestFromToolApproval(approvalRequest(marker(), "call_plain"), context);
    await new FilePermissionStore(plainFile).createRequest(plainRequest);
    delete process.env.OMEGA_STORE_ENCRYPTION;
    expect((JSON.parse(await readFile(plainFile, "utf8")) as { requests: unknown[] }).requests).toHaveLength(1);

    await copyFile(plainFile, file);
    const before = await readFile(file, "utf8");
    const store = new FilePermissionStore(file);
    const error = await caught(store.listRequests());
    expect(error).toMatchObject({ name: "StoreKeyError", code: "OMEGA_STORE_PLAIN_REFUSED" });
    expect((error as Error).message).toContain("OMEGA_STORE_ENCRYPTION=off");
    expect(await caught(store.createRequest(sealedRequest))).toMatchObject({ name: "StoreKeyError" });
    expect(await readFile(file, "utf8")).toBe(before);

    // Encryption switched off is the opt-out: the plain file is read again.
    process.env.OMEGA_STORE_ENCRYPTION = "off";
    expect((await store.listRequests()).map((request) => request.id)).toEqual([plainRequest.id]);
  });

  it("a v1 file still opens and is rewritten as v2 on its next change", async () => {
    const file = path.join(workspace, ".omega", "workflow-runs.json");
    const first = marker();
    process.env.OMEGA_STORE_ENCRYPTION = "off";
    const firstId = await saveWorkflowRun(new FileWorkflowRunStore(file), first);
    delete process.env.OMEGA_STORE_ENCRYPTION;
    await writeFile(file, sealAsFirstRelease(await readFile(file, "utf8"), process.env.OMEGA_STORE_KEY!), "utf8");

    const store = new FileWorkflowRunStore(file);
    expect((await store.get(firstId))?.input.input).toBe(first);
    const second = marker();
    const secondId = await saveWorkflowRun(store, second);

    const raw = await readFile(file, "utf8");
    expect(raw.startsWith(ENCRYPTED_V2)).toBe(true);
    expect(raw).not.toContain(first);
    expect(raw).not.toContain(second);
    expect((await new FileWorkflowRunStore(file).list()).map((record) => record.id).sort()).toEqual([firstId, secondId].sort());
  });

  it("a pre-encryption plain store is still read and encrypted on its next change", async () => {
    const file = path.join(workspace, ".omega", "runs.json");
    const first = marker();
    process.env.OMEGA_STORE_ENCRYPTION = "off";
    const created = await new FileDurableRunStore(file).create({ agent, input: { input: first }, status: "queued" });
    delete process.env.OMEGA_STORE_ENCRYPTION;
    expect(JSON.parse(await readFile(file, "utf8"))).toHaveLength(1);

    const store = new FileDurableRunStore(file);
    expect((await store.get(created.id))?.input.input).toBe(first);
    await store.update(created.id, { status: "running" });

    const raw = await readFile(file, "utf8");
    expect(raw.startsWith(ENCRYPTED_V2)).toBe(true);
    expect(raw).not.toContain(first);
    expect((await stat(`${file}.encrypted`)).isFile()).toBe(true);
    expect((await new FileDurableRunStore(file).get(created.id))?.status).toBe("running");
  });

  it("a plain store whose first encrypted save fails is still read as plain", async () => {
    const file = path.join(workspace, ".omega", "workflow-runs.json");
    const first = marker();
    process.env.OMEGA_STORE_ENCRYPTION = "off";
    const firstId = await saveWorkflowRun(new FileWorkflowRunStore(file), first);
    delete process.env.OMEGA_STORE_ENCRYPTION;
    const before = await readFile(file, "utf8");

    // The store writes `<file>.<pid>.tmp` and renames it into place; a directory there makes that write fail.
    await mkdir(`${file}.${process.pid}.tmp`);
    const store = new FileWorkflowRunStore(file);
    expect(await caught(saveWorkflowRun(store, marker()))).toBeInstanceOf(Error);
    await rm(`${file}.${process.pid}.tmp`, { recursive: true });

    expect(await readFile(file, "utf8")).toBe(before);
    expect((await store.get(firstId))?.input.input).toBe(first);
  });

  it("OMEGA_STORE_ENCRYPTION=off takes a store back to plain, and turning encryption on again encrypts it", async () => {
    const file = path.join(workspace, ".omega", "workflow-runs.json");
    const sealedId = await saveWorkflowRun(new FileWorkflowRunStore(file), marker());

    process.env.OMEGA_STORE_ENCRYPTION = "off";
    const plainId = await saveWorkflowRun(new FileWorkflowRunStore(file), marker());
    expect((JSON.parse(await readFile(file, "utf8")) as Array<{ id: string }>).map((record) => record.id).sort()).toEqual([sealedId, plainId].sort());

    delete process.env.OMEGA_STORE_ENCRYPTION;
    const store = new FileWorkflowRunStore(file);
    expect((await store.list()).map((record) => record.id).sort()).toEqual([sealedId, plainId].sort());
    const laterId = await saveWorkflowRun(store, marker());
    expect((await readFile(file, "utf8")).startsWith(ENCRYPTED_V2)).toBe(true);
    expect((await store.list()).map((record) => record.id).sort()).toEqual([sealedId, plainId, laterId].sort());
  });
});
