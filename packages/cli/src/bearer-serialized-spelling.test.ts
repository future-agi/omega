import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { datasetsCommand } from "./datasets-command.js";
import { evaluatorsCommand } from "./evaluators-command.js";
import { experimentRemoteCommand } from "./experiment-remote.js";

// A bearer that starts with "n": a server value ending in a newline followed by the rest of the
// bearer serializes as `\n` + rest, which spells the bearer literally in JSON text even though no
// decoded value contains it.
const rest = "SerializedSpellingFixture~+/=";
const token = `n${rest}`;
const reflected = `x\n${rest}`;

let dir: string, tokenFile: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "omega-serialized-spelling-"));
  tokenFile = join(dir, "token");
  await writeFile(tokenFile, token, { mode: 0o600 });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function reply(body: unknown) { vi.stubGlobal("fetch", vi.fn(async () => Response.json(body))); }

describe("serialized output never spells the bearer through a JSON escape", () => {
  const datasetBody = { protocol: "studio-datasets/1", name: "Sample_1", location: null,
    rows: [{ id: "row-0", input: { note: reflected }, output: null, source: null, createdAt: null }] };

  it("datasets get --json refuses instead of printing the bearer", async () => {
    reply(datasetBody);
    let text = "";
    const code = await datasetsCommand(["get", "Sample_1", "--json", "--server", "https://studio.invalid", "--token-file", tokenFile],
      { stdout: (chunk) => { text += chunk; } });
    expect(code).toBe(1);
    expect(text.includes(rest)).toBe(false);
  });

  it("datasets export refuses and writes no JSONL file", async () => {
    reply(datasetBody);
    const out = join(dir, "rows.jsonl");
    let text = "";
    const code = await datasetsCommand(["export", "Sample_1", "--out", out, "--server", "https://studio.invalid", "--token-file", tokenFile],
      { stdout: (chunk) => { text += chunk; } });
    expect(code).toBe(1);
    expect(text.includes(rest)).toBe(false);
    expect(await readdir(dir)).toEqual(["token"]);
  });

  it("experiment list --json refuses instead of printing the bearer", async () => {
    reply({ protocol: "studio-experiments/1", experiments: [{ id: "candidate", name: reflected, status: "completed",
      createdAt: "2026-11-17T00:00:00Z", dataset: "examples", entryId: "check", preset: null, metadata: {} }] });
    let stdout = "", stderr = "";
    const code = await experimentRemoteCommand(["list", "--json", "--server", "https://studio.invalid", "--token-file", tokenFile], {
      stdout: { write: (chunk: string | Uint8Array) => { stdout += String(chunk); return true; } },
      stderr: { write: (chunk: string | Uint8Array) => { stderr += String(chunk); return true; } },
    });
    expect(code).toBe(1);
    expect(stdout.includes(rest) || stderr.includes(rest)).toBe(false);
  });

  it("evaluators push --json refuses instead of printing the bearer, and leaves the store unchanged", async () => {
    const store = join(dir, "store"), file = join(store, "greeting.json");
    const judge = { kind: "output.contains", params: { text: "hello" } };
    await mkdir(store);
    await writeFile(file, JSON.stringify(judge));
    reply({ name: "greeting", version: 2, judge, description: reflected });
    let text = "";
    const code = await evaluatorsCommand(["push", "greeting", "--json", "--server", "https://fixture.invalid", "--token-file", tokenFile, "--store", store],
      { stdout: (chunk) => { text += chunk; } });
    expect(code).toBe(1);
    expect(text.includes(rest)).toBe(false);
    expect((await readFile(file, "utf8")) === JSON.stringify(judge)).toBe(true);
  });
});
