import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OMEGA_AGENTS_HELP, runOmegaAgentsCli } from "./cli.js";
import { readOmegaAgentSession } from "./session-read.js";
import type { CreateOmegaAgentOptions } from "./types.js";

// Keep the real factory, echo provider and durable session path; give the run an empty synthetic environment.
vi.mock("./create.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./create.js")>();
  return { ...actual, createOmegaAgent: vi.fn((options: CreateOmegaAgentOptions) => actual.createOmegaAgent({ ...options, env: {} })) };
});

const dirs: string[] = [];
beforeEach(() => { vi.stubGlobal("fetch", vi.fn(() => { throw new Error("network forbidden in CLI compaction tests"); })); });
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function cli(args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "", stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { stdout += String(chunk); return true; });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
  try { return { code: await runOmegaAgentsCli(args), stdout, stderr }; }
  finally { out.mockRestore(); err.mockRestore(); }
}

async function run(root: string, flags: readonly string[]) {
  const { code, stdout, stderr } = await cli(["run", "hello", "--model", "echo", "--workspace", root, "--json", "--no-browser", ...flags]);
  expect(code, stderr).toBe(0);
  const result = JSON.parse(stdout) as { sessionId?: string; capabilities: { name: string; status: string }[] };
  return { sessionId: result.sessionId, compaction: result.capabilities.find((c) => c.name === "context compaction")?.status };
}

it("--no-compact turns off the default local compaction and keeps the session persisted", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-ctx2-cli-"))); dirs.push(root);
  expect((await run(root, [])).compaction).toBe("configured");
  const off = await run(root, ["--no-compact"]);
  expect(off.compaction).toBe("unavailable");
  expect(off.sessionId).toBeTruthy();
  expect(await readOmegaAgentSession(root, off.sessionId!)).toBeDefined();
});

it("--no-compact conflicts with --compact", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-ctx2-cli-"))); dirs.push(root);
  const { code, stderr } = await cli(["run", "hello", "--model", "echo", "--workspace", root, "--compact", "--no-compact"]);
  expect(code).toBe(2);
  expect(stderr).toMatch(/--no-compact cannot be combined with --compact/);
});

it("--help lists --no-compact and describes compaction as the local default", () => {
  expect(OMEGA_AGENTS_HELP).toMatch(/^--no-compact\s/m);
  expect(OMEGA_AGENTS_HELP).not.toMatch(/Compaction and output offload are off unless requested above/);
  expect(OMEGA_AGENTS_HELP).not.toMatch(/^--compact\s+Summarize older turns at 24000/m);
});

it("the package README does not list context compaction as opt-in", async () => {
  const readme = await readFile(new URL("../../README.md", import.meta.url), "utf8");
  const sentences = readme.split(/(?<=[.;])\s+/);
  const optIn = sentences.filter((sentence) => /context compaction/i.test(sentence) && /\bopt-in\b/i.test(sentence));
  expect(optIn).toEqual([]);
  expect(readme).toMatch(/Local sessions compact by default; `context\.compaction: false` or CLI `--no-compact` turns it off/);
});
