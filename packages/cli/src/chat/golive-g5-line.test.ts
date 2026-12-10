import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider, type ModelRequest } from "@omega/core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { chatCommand } from "../chat-command.js";

afterEach(() => vi.unstubAllEnvs());

async function* lines(input: readonly string[]): AsyncIterable<string> {
  for (const line of input) yield line;
}

async function harness() {
  const root = await mkdtemp(path.join(tmpdir(), "g5-line-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const env = { HOME: root, OMEGA_HOME: path.join(root, ".omega"), OMEGA_BRAIN_DIR: path.join(root, "brain"), OMEGA_NO_UPDATE_CHECK: "1" };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const output: string[] = [];
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "g5-fixture", supports: ["text"],
    async generate(request) { requests.push(request); return { content: "fixture reply" }; }
  };
  return {
    root, requests, text: () => output.join(""),
    run: (input: readonly string[], json: boolean, extra: readonly string[] = []) => chatCommand(
      ["--classic", "--lean", "--no-learning", "--no-learned-skills", "--model", "g5-fixture", "--session", "g5-line", ...(json ? ["--json"] : []), ...extra],
      { workspace: root, provider, isTty: false, color: false, env,
        memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(),
        stdout: { write(value) { output.push(typeof value === "string" ? value : Buffer.from(value).toString("utf8")); return true; } }, stdin: lines(input) }
    )
  };
}

function jsonRecords(text: string, everyLine: boolean): Array<Record<string, any>> {
  const nonempty = text.split("\n").filter((line) => line.trim() !== "");
  const selected = everyLine ? nonempty : nonempty.filter((line) => line.startsWith("{"));
  for (const line of selected) expect(() => JSON.parse(line)).not.toThrow();
  return selected.map((line) => JSON.parse(line) as Record<string, any>);
}

it.each([false, true])("CHAT-LINE-001 full chat continues through status and exit after bad regex json=%s", async (json) => {
  const h = await harness();
  await expect(h.run(["fixture task", "/eval regex [", "/status --json", "/exit"], json)).resolves.toBe(0);
  expect(jsonRecords(h.text(), json).some((record) => record.status?.turns === 1)).toBe(true);
  expect(h.requests).toHaveLength(1);
}, 30_000);

it.each([false, true])("CHAT-LINE-002 full chat continues through status and exit after directory export json=%s", async (json) => {
  const h = await harness();
  await mkdir(path.join(h.root, "directory"));
  await expect(h.run(["fixture task", "/export directory", "/status --json", "/exit"], json)).resolves.toBe(0);
  expect(jsonRecords(h.text(), json).some((record) => record.status?.turns === 1)).toBe(true);
  expect(h.requests).toHaveLength(1);
}, 30_000);

it.each([false, true])("CHAT-LINE-003 global JSON is framing, not preview, for ask json=%s", async (json) => {
  const h = await harness();
  await expect(h.run(["/ask fixture task", "/ask fixture preview --json", "/status --json", "/exit"], json)).resolves.toBe(0);
  expect(h.requests).toHaveLength(1);
  const records = jsonRecords(h.text(), json);
  expect(records.some((record) => record.status?.turns === 1)).toBe(true);
  expect(records.some((record) => record.workflowModePreview?.execution.status === "preview")).toBe(true);
}, 30_000);

it("CHAT-LINE-004 all stdout lines remain parseable through import status and eval usage", async () => {
  const h = await harness();
  await expect(h.run(["/import status", "/eval", "/eval unknown fixture", "/status", "/exit"], true)).resolves.toBe(0);
  const records = jsonRecords(h.text(), true);
  expect(records.some((record) => record.importStatus?.mode === "status")).toBe(true);
  expect(records.filter((record) => record.commandError?.token === "/eval")).toHaveLength(2);
  expect(records.some((record) => record.status?.turns === 0)).toBe(true);
  expect(h.requests).toHaveLength(0);
}, 30_000);

it.each(["--backend", "--session"])("CHAT-LINE-005 line launch refuses missing %s before executing any turn", async (flag) => {
  const h = await harness();
  await expect(h.run(["fixture task", "/exit"], true, [flag])).resolves.toBe(1);
  expect(h.requests).toHaveLength(0);
  expect(jsonRecords(h.text(), true)).toEqual([expect.objectContaining({ commandError: expect.objectContaining({ reason: "missing-arguments" }) })]);
}, 30_000);
