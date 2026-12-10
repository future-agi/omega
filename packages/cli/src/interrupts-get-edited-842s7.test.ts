import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { ownField } from "./own-fields.js";

async function interruptsCommand(args: readonly string[], io: { stdout: (text: string) => void; stderr: (text: string) => void }): Promise<number> {
  const module = await import("./interrupts-command.js");
  return module.interruptsCommand(args, io);
}

const directories: string[] = [];
const servers: Server[] = [];
let suiteRoot: string;
beforeAll(async () => {
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  suiteRoot = await mkdtemp(join(root, "interrupts-get-edited-842s7-"));
});
afterAll(async () => { await rm(suiteRoot, { recursive: true, force: true }); });
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

const PLACEHOLDER = "reviewer note withheld";
const profileToken = "profile-fixture-token-0123456789";

type Reply = { status?: number; body?: unknown; raw?: string };
type Seen = { method: string; url: string };

const interrupt = (resolution: Record<string, unknown> | null, input: unknown = { order: "A-1001", amount: 80 }) => ({
  id: "int-edited", runId: "run-1", threadId: "thread-a", entryId: "support", workflowId: "wf-1", kind: "approval", nodeId: "approve",
  label: "Approve refund", key: "approval-int-edited", checkpointId: "cp-1", reason: "Refund over the limit needs a person.",
  input, answerSchema: null, breakpoint: null, decisions: ["approve", "reject", "edit"], status: resolution === null ? "pending" : "resolved",
  createdAt: "2026-11-18T10:00:00.000Z", updatedAt: "2026-11-18T10:00:00.000Z", expiresAt: null, resolution
});

async function fixture(options: { edits?: Record<string, unknown>; actor?: string; capabilities?: string[]; infoStatus?: number; input?: unknown } = {}) {
  const directory = await mkdtemp(join(suiteRoot, "case-"));
  directories.push(directory);
  vi.stubEnv("HOME", directory);
  vi.stubEnv("USERPROFILE", directory);
  vi.stubEnv("OMEGA_HOME", join(directory, "home"));
  vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_INTERRUPTS_SERVER", undefined);
  vi.stubEnv("OMEGA_INTERRUPTS_TOKEN_FILE", undefined);
  createProfile({ name: "active" });
  setActiveProfile(process.env, "active");
  const tokenFile = join(profileHome(), "token");
  await writeFile(tokenFile, profileToken, { mode: 0o600 });
  const seen: Seen[] = [];
  const actor = options.actor ?? "local";
  const resolution = options.edits === undefined
    ? { decision: "approve", reason: null, answer: null, actor, resolvedAt: "2026-11-18T10:05:00.000Z", receiptId: "rcpt-edited" }
    : { decision: "approve", reason: null, answer: null, edits: options.edits, actor, resolvedAt: "2026-11-18T10:05:00.000Z", receiptId: "rcpt-edited" };
  const item = interrupt(resolution, options.input);
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const method = ownField(request, "method") ?? "";
      const url = ownField(request, "url") ?? "";
      seen.push({ method, url });
      const path = new URL(url, "http://localhost").pathname;
      let reply: Reply;
      if (path === "/studio/v1/info") {
        reply = options.infoStatus === undefined
          ? { body: { capabilities: options.capabilities ?? ["content-lane-off"] } }
          : { status: options.infoStatus, body: { error: { code: "unavailable" } } };
      } else {
        reply = { body: item };
      }
      response.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      response.end(reply.raw ?? JSON.stringify(reply.body));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  setProfileConnection(process.env, "active", { studioServer: url, tokenFile }, captureProfileRequester());
  const run = async (...args: string[]) => {
    let stdout = "";
    let stderr = "";
    const code = await interruptsCommand(args, { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } });
    return { code, stdout, stderr };
  };
  return { run, seen, item };
}

const resolution = (edits: Record<string, unknown>, actor = "local") => ({
  decision: "approve", reason: null, answer: null, edits, actor, resolvedAt: "2026-11-18T10:05:00.000Z", receiptId: "rcpt-edited"
});

describe("omega interrupts get edited approvals", () => {
  it("prints a capture-off edited approval with the input and withheld edited value", async () => {
    const f = await fixture({ edits: { order: "A-1001", amount: PLACEHOLDER }, capabilities: ["content-lane-off"] });
    const result = await f.run("get", "int-edited");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Resolved   approve with edits by you (local) at 2026-11-18T10:05:00.000Z (receipt rcpt-edited)\n");
    expect(result.stdout).toContain("Input      {\"order\":\"A-1001\",\"amount\":80} (as asked, before the edit)\n");
    expect(result.stdout).toContain("Runs with  order: A-1001\n");
    expect(result.stdout).toContain("           amount: Edited value withheld (content capture off) (edited; was 80)\n");
    expect(result.stdout).not.toContain("Resolved   approve by");
    for (const line of result.stdout.split("\n")) {
      if (line.startsWith("Input      ")) continue;
      if (line.includes("80")) expect(line).toBe("           amount: Edited value withheld (content capture off) (edited; was 80)");
    }
  });

  it("prints the API placeholder when capture is on", async () => {
    const f = await fixture({ edits: { amount: PLACEHOLDER }, capabilities: ["call-try"] });
    const result = await f.run("get", "int-edited");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Resolved   approve with edits by you (local) at 2026-11-18T10:05:00.000Z (receipt rcpt-edited)\n");
    expect(result.stdout).toContain("amount: reviewer note withheld (edited; was 80)\n");
    expect(result.stdout).not.toContain("Edited value withheld (content capture off)");
  });

  it("prints real edited values without requesting studio info", async () => {
    const f = await fixture({ edits: { order: "A-1001", amount: 25 }, capabilities: ["content-lane-off"] });
    const result = await f.run("get", "int-edited");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("amount: 25 (edited; was 80)\n");
    expect(result.stdout).toContain("order: A-1001\n");
    expect(result.stdout).not.toContain("order: A-1001 (edited;");
    expect(f.seen.map(({ url }) => url)).toEqual(["/studio/v1/interrupts/int-edited"]);
  });

  it("keeps plain approvals and renders every actor in Studio words", async () => {
    for (const [actor, words] of [["local", "you"], ["token", "the access token"], ["user:ada", "ada"], ["ops", "ops"]] as const) {
      const f = await fixture({ actor });
      const result = await f.run("get", "int-edited");
      expect(result.code, result.stderr).toBe(0);
      const suffix = words === actor ? `by ${actor}` : `by ${words} (${actor})`;
      expect(result.stdout).toContain(`Resolved   approve ${suffix} at 2026-11-18T10:05:00.000Z (receipt rcpt-edited)\n`);
      expect(result.stdout).not.toContain("Runs with");
    }
  });

  it("adds withheld edited arguments to JSON without changing the server interrupt", async () => {
    const edits = { amount: PLACEHOLDER, order: "A-1001" };
    const f = await fixture({ edits, capabilities: ["content-lane-off"] });
    const result = await f.run("get", "int-edited", "--json");
    expect(result.code, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(output).toMatchObject({ resolution: resolution(edits) });
    expect(output.editedArguments).toEqual([
      { name: "amount", edited: true, withheld: true, label: "Edited value withheld (content capture off)", was: 80 },
      { name: "order", edited: false, withheld: false, value: "A-1001" }
    ]);
    expect((output.resolution as Record<string, unknown>).edits).toEqual(edits);
  });

  it("does not add edited arguments to plain approval JSON", async () => {
    const f = await fixture();
    const result = await f.run("get", "int-edited", "--json");
    expect(result.code, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(output).not.toHaveProperty("editedArguments");
    const text = await f.run("get", "int-edited");
    expect(text.stdout).toContain("Resolved   approve by you (local) at 2026-11-18T10:05:00.000Z (receipt rcpt-edited)\n");
  });

  it("uses the exact Studio edited-value label", async () => {
    const studioPath = fileURLToPath(new URL("../../studio-ui/src/receipts/withheld-labels.ts", import.meta.url));
    const studioSource = await readFile(studioPath, "utf8");
    expect(studioSource).toContain('export const EDITED_VALUE_WITHHELD = "Edited value withheld (content capture off)"');
    const cli = await import("./interrupt-decision-words.js");
    expect(cli.EDITED_VALUE_WITHHELD).toBe("Edited value withheld (content capture off)");
  });

  it("marks an argument the request did not hold as edited, in text and JSON", async () => {
    const f = await fixture({ edits: { order: "A-1001", amount: 80, note: "goodwill" }, capabilities: ["content-lane-off"] });
    const result = await f.run("get", "int-edited");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Runs with  order: A-1001\n           amount: 80\n           note: goodwill (edited; not in the request)\n");
    const output = JSON.parse((await f.run("get", "int-edited", "--json")).stdout) as Record<string, unknown>;
    expect(output.editedArguments).toEqual([
      { name: "order", edited: false, withheld: false, value: "A-1001" },
      { name: "amount", edited: false, withheld: false, value: 80 },
      { name: "note", edited: true, withheld: false, value: "goodwill" }
    ]);
  });

  it("prints the Runs with lines for a tool interrupt and keeps an own __proto__ member in JSON", async () => {
    const f = await fixture({ edits: { order: "A-1001", amount: PLACEHOLDER }, capabilities: ["content-lane-off"] });
    Object.assign(f.item, { kind: "tool", tool: { toolName: "refund", callId: "call-1" } });
    Object.defineProperty(f.item, "__proto__", { value: { note: "server member" }, enumerable: true, configurable: true, writable: true });
    const result = await f.run("get", "int-edited");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Kind       tool\n");
    expect(result.stdout).toContain("Runs with  order: A-1001\n           amount: Edited value withheld (content capture off) (edited; was 80)\n");
    const output = JSON.parse((await f.run("get", "int-edited", "--json")).stdout) as Record<string, unknown>;
    expect(Object.hasOwn(output, "__proto__") && Object.getOwnPropertyDescriptor(output, "__proto__")?.value).toEqual({ note: "server member" });
    expect(output).toHaveProperty("editedArguments");
  });

  it("shows the placeholder when studio info fails", async () => {
    const f = await fixture({ edits: { amount: PLACEHOLDER }, infoStatus: 500 });
    const result = await f.run("get", "int-edited");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("amount: reviewer note withheld (edited; was 80)\n");
    expect(result.stdout).not.toContain("Edited value withheld (content capture off)");
  });
});
