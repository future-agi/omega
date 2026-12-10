import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { experimentRemoteCommand } from "./experiment-remote.js";

const prefix = "Synthetic-Experiment-Fixture";
const token = `${prefix}~+/=`;
// encodeURIComponent leaves ~ literal; other encoders escape it too.
const upper = `${prefix}%7E%2B%2F%3D`, lower = `${prefix}%7e%2b%2f%3d`;
const spellings = [token, encodeURIComponent(token), upper, lower];
const reflected = `cases: ${spellings.join(" | ")}`;
const masked = "cases: [redacted] | [redacted] | [redacted] | [redacted]";
const args = { list: ["list"], get: ["get", "candidate"], compare: ["compare", "candidate", "--baseline", "baseline"] };
type Verb = keyof typeof args;

function reply(verb: Verb, text: string, metadata: Record<string, unknown>) {
  const protocol = "studio-experiments/1";
  const summary = { id: "candidate", name: "Recall", status: "completed", createdAt: "2026-11-17T00:00:00Z",
    dataset: "examples", entryId: "check", preset: null };
  switch (verb) {
    case "list": return { protocol, experiments: [{ ...summary, name: text, metadata }] };
    case "get": return { protocol, ...summary, evaluators: [], results: [{ rowId: "case-1", status: "scored",
      score: 1, passed: true, judges: [], error: text, metadata }] };
    case "compare": return { protocol, candidateId: "candidate", baselineId: "baseline", status: "improved",
      verdict: "better", summary: "Score improved", rows: [], changes: [{ metric: text, direction: "up", metadata }] };
  }
}

let dir: string, tokenFile: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "omega-experiment-output-"));
  tokenFile = join(dir, "token");
  await writeFile(tokenFile, token, { mode: 0o600 });
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

async function run(verb: Verb, response: Response, json: boolean) {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
  let stdout = "", stderr = "";
  const code = await experimentRemoteCommand([...args[verb], "--server", "https://studio.invalid", "--token-file", tokenFile,
    ...(json ? ["--json"] : [])], {
    stdout: { write: (chunk: string | Uint8Array) => { stdout += String(chunk); return true; } },
    stderr: { write: (chunk: string | Uint8Array) => { stderr += String(chunk); return true; } },
  });
  // Check before diffing any output, so RED diagnostics cannot print the reflected fixture.
  expect((stdout + stderr).includes(prefix), "output contains bearer-derived text").toBe(false);
  return { code, stdout, stderr };
}

const verbs: Verb[] = ["list", "get", "compare"];
describe.each(verbs)("experiment %s successful response", (verb) => {
  it("redacts bearer spellings in JSON values and an encoded key without losing the record", async () => {
    const body = reply(verb, reflected, { [`key:${lower}`]: [upper, "keep"] });
    const result = await run(verb, Response.json(body), true);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual(reply(verb, masked, { "key:[redacted]": ["[redacted]", "keep"] }));
  });

  it("redacts each spelling in displayed table cells", async () => {
    const result = await run(verb, Response.json(reply(verb, reflected, {})), false);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(masked);
  });

  it("refuses colliding JSON keys atomically with a fixed diagnostic", async () => {
    const diagnostics: string[] = [];
    for (const [label, first, second] of [["first", upper, lower], ["second", "[redacted]", lower]] as const) {
      const metadata = { [`${label}:${first}`]: 1, [`${label}:${second}`]: 2 };
      const result = await run(verb, Response.json(reply(verb, "ordinary cell", metadata)), true);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.trim().length).toBeGreaterThan(0);
      diagnostics.push(result.stderr);
    }
    expect(diagnostics[0]).toBe(diagnostics[1]);
  });
});

describe("experiment HTTP failures", () => {
  it.each(["empty", "non-JSON"])("keeps the status-only diagnostic for a %s response body", async (kind) => {
    const response = new Response(kind === "empty" ? null : `proxy failure: ${lower}`, { status: 502 });
    const result = await run("list", response, true);
    expect(result).toEqual({ code: 1, stdout: "", stderr: "experiment: request_failed (HTTP 502)\n" });
  });
});
