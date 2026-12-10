import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider, type ModelRequest } from "@omega/core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { chatCommand } from "../chat-command.js";

const fault = vi.hoisted(() => ({ target: "", operation: "writeFile", code: "", hits: 0, partial: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
      if (fault.operation === "mkdir" && String(args[0]) === fault.target) {
        fault.hits += 1;
        throw Object.assign(new Error(`${fault.code}: mkdir '${fault.target}'`), { code: fault.code });
      }
      return actual.mkdir(...args);
    },
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      if (fault.operation === "writeFile" && String(args[0]) === fault.target) {
        fault.hits += 1;
        if (fault.partial) await actual.writeFile(args[0], "partial", { encoding: "utf8" });
        throw Object.assign(new Error(`${fault.code}: write '${fault.target}'`), { code: fault.code });
      }
      return actual.writeFile(...args);
    }
  };
});
afterEach(() => { vi.unstubAllEnvs(); Object.assign(fault, { target: "", code: "", hits: 0, partial: false }); });

async function* lines(input: readonly string[]): AsyncIterable<string> { for (const line of input) yield line; }
async function harness() {
  const root = await mkdtemp(path.join(tmpdir(), "g5-r3-line-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const env = { HOME: root, OMEGA_HOME: path.join(root, ".omega"), OMEGA_BRAIN_DIR: path.join(root, "brain"), OMEGA_NO_UPDATE_CHECK: "1" };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const output: string[] = [];
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "g5-fixture", supports: ["text"],
    async generate(request) { requests.push({ ...request, messages: structuredClone(request.messages) }); return { content: "fixture reply" }; }
  };
  return { root, requests, text: () => output.join(""),
    run: (input: readonly string[], json: boolean) => chatCommand(
      ["--classic", "--lean", "--no-learning", "--no-learned-skills", "--model", "g5-fixture", "--session", "g5-line", ...(json ? ["--json"] : [])],
      { workspace: root, provider, isTty: false, color: false, env,
        memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(),
        stdout: { write(value) { output.push(typeof value === "string" ? value : Buffer.from(value).toString("utf8")); return true; } }, stdin: lines(input) })
  };
}
function records(text: string, json: boolean): Array<Record<string, any>> {
  const nonempty = text.split("\n").filter((line) => line.trim() !== "");
  const selected = json ? nonempty : nonempty.filter((line) => line.startsWith("{"));
  for (const line of selected) expect(() => JSON.parse(line)).not.toThrow();
  return selected.map((line) => JSON.parse(line) as Record<string, any>);
}
function regexDiagnostic(): string {
  try { new RegExp("["); } catch (error) { if (error instanceof SyntaxError) return error.message; throw error; }
  throw new Error("fixture must be invalid");
}
it.each([false, true])("G5-USER-001 CHAT-LINE-001 regex diagnostic survives recovery and status json=%s", async (json) => {
  const h = await harness();
  await expect(h.run(["fixture task", "/eval regex [", "/status --json", "/exit"], json)).resolves.toBe(0);
  const rows = records(h.text(), json);
  expect(rows.some((row) => row.status?.turns === 1)).toBe(true);
  expect(h.requests).toHaveLength(1);
  if (json) {
    const error = rows.find((row) => row.commandError?.token === "/eval")?.commandError;
    expect(error).toMatchObject({ reason: "invalid-arguments", diagnostic: regexDiagnostic() });
    expect(error.detail).toContain("/eval <contains|exact|regex>");
  } else expect(h.text()).toContain(regexDiagnostic());
}, 30_000);

const capacityCases = ["ENOSPC", "EDQUOT"].flatMap((code) => ["mkdir", "writeFile"].flatMap((operation) => [false, true].map((json) => ({ code, operation, json }))));
it.each(capacityCases)("G5-CORRECTNESS-001 CHAT-LINE-002 $code at $operation continues with truthful writes json=$json", async ({ code, operation, json }) => {
  const h = await harness();
  const destination = path.join(h.root, "blocked", "transcript.md");
  Object.assign(fault, { code, operation, target: operation === "mkdir" ? path.dirname(destination) : destination, partial: operation === "writeFile" });
  await expect(h.run(["fixture task", "/export blocked/transcript.md", "/export recovered.md", "/status --json", "/exit"], json)).resolves.toBe(0);
  expect(fault.hits).toBe(1);
  expect(await readFile(path.join(h.root, "recovered.md"), "utf8")).toContain("fixture reply");
  if (operation === "writeFile") expect(await readFile(destination, "utf8")).toBe("partial");
  const rows = records(h.text(), json);
  expect(rows.some((row) => row.status?.turns === 1)).toBe(true);
  expect(h.requests).toHaveLength(1);
  if (json) {
    expect(rows.find((row) => row.export?.ok === false)?.export).toMatchObject({
      ok: false, reason: code, path: "blocked/transcript.md", absolutePath: destination,
      writes: operation === "writeFile" ? null : false,
      writeState: operation === "writeFile" ? "unknown" : "not-started"
    });
    expect(rows.some((row) => row.export?.ok === true && row.export?.writes === true)).toBe(true);
  } else { expect(h.text()).toContain(code); expect(h.text()).toContain(destination); }
}, 30_000);

it.each(["EISDIR", "EACCES", "EROFS"])("G5-USER-002 CHAT-LINE-002 human %s exposes cause and destination then exports successfully", async (code) => {
  const h = await harness();
  const destination = path.join(h.root, "destination");
  if (code === "EISDIR") await mkdir(destination);
  else Object.assign(fault, { code, operation: "writeFile", target: destination });
  await expect(h.run(["fixture task", "/export destination", "/export recovered.md", "/status --json", "/exit"], false)).resolves.toBe(0);
  expect(h.text()).toContain(code);
  expect(h.text()).toContain(destination);
  expect(h.text()).toContain("Could not export transcript.");
  expect(await readFile(path.join(h.root, "recovered.md"), "utf8")).toContain("fixture reply");
  expect(records(h.text(), false).some((row) => row.status?.turns === 1)).toBe(true);
}, 30_000);

it.each([false, true])("CHAT-LINE-003 review queues one request and inline preview preserves history json=%s", async (json) => {
  const h = await harness();
  await expect(h.run(["/review fixture task", "/review fixture preview --json", "/history --json", "/status --json", "/exit"], json)).resolves.toBe(0);
  expect(h.requests).toHaveLength(1);
  expect(JSON.stringify(h.requests[0]?.messages)).toContain("fixture task");
  const rows = records(h.text(), json);
  expect(rows.some((row) => row.status?.turns === 1)).toBe(true);
  expect(rows.filter((row) => row.promptWorkflowPreview?.execution.status === "preview")).toHaveLength(1);
  if (json) expect(rows.filter((row) => row.promptWorkflowPreview?.execution.status === "queued")).toHaveLength(1);
}, 30_000);
it.each([false, true])("CHAT-LINE-003 retry appends one attempt and inline preview makes no request json=%s", async (json) => {
  const h = await harness();
  await expect(h.run(["fixture task", "/retry --json", "/retry", "/history --json", "/status --json", "/exit"], json)).resolves.toBe(0);
  expect(h.requests).toHaveLength(2);
  const last = h.requests[1]!.messages;
  expect(last.filter((message) => message.role === "user" && message.content === "fixture task")).toHaveLength(2);
  expect(last.some((message) => message.role === "assistant" && message.content === "fixture reply")).toBe(true);
  const rows = records(h.text(), json);
  expect(rows.some((row) => row.status?.turns === 2)).toBe(true);
  expect(rows.filter((row) => row.retry?.status === "preview")).toHaveLength(1);
  if (json) expect(rows.filter((row) => row.retry?.status === "queued")).toHaveLength(1);
}, 30_000);
