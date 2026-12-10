import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FileDurableRunStore, type AgentSpec, type DurableRunRecord } from "@omega/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { promisesJsonOutput } from "./cli-main.js";
import { shortRunId } from "./runs-list-table.js";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../../.omega/cli-tests/", import.meta.url));
// Synthetic fixture only; never inherit real credentials or contact a model provider.
const SECRET = "12345678";
const agent: AgentSpec = { id: "desk", name: "Desk", instructions: "Answer.", model: "echo" };

interface Fixture {
  readonly dir: string;
  readonly file: string;
  readonly ordered: readonly DurableRunRecord[];
}

interface Outcome {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

let root = "";

async function prepare(seed = true): Promise<Fixture> {
  const dir = await mkdtemp(path.join(root, "case-"));
  await mkdir(path.join(dir, "home"));
  const file = path.join(dir, "runs.json");
  if (!seed) return { dir, file, ordered: [] };
  const store = new FileDurableRunStore(file);
  // Export is newest first: the numeric collision must be in the first JSONL document.
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const text = await store.create({
      agent: { ...agent, id: `desk-${SECRET}` },
      input: { input: `text containing${SECRET}`, metadata: { kind: "text" } },
      status: "succeeded"
    });
    vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
    const numeric = await store.create({
      agent,
      input: { input: "numeric fixture", metadata: { tokens: Number(SECRET), kind: "numeric" } },
      status: "queued"
    });
    return { dir, file, ordered: [numeric, text] };
  } finally {
    vi.useRealTimers();
  }
}

async function omega(fixture: Fixture, args: readonly string[]): Promise<Outcome> {
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: path.join(fixture.dir, "home"),
    OMEGA_HOME: path.join(fixture.dir, "omega-home"),
    OMEGA_BRAIN_DIR: path.join(fixture.dir, "brain"),
    TMPDIR: fixture.dir,
    OMEGA_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
    OMEGA_TEST_API_KEY: SECRET,
    // prepare() seeded the store in this process, encrypted with the setup's key: the CLI reads it with the same key.
    OMEGA_STORE_KEY: process.env.OMEGA_STORE_KEY
  };
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, "runs", ...args], {
      cwd: fixture.dir, env, encoding: "utf8", timeout: 30_000
    }, (error, stdout, stderr) => {
      const failed = error as (Error & { code?: unknown; killed?: boolean }) | null;
      resolve({
        code: failed === null ? 0 : failed.killed === true || typeof failed.code !== "number" ? null : failed.code,
        stdout,
        stderr
      });
    });
  });
}

function expectMaskedJsonl(outcome: Outcome, fixture: Fixture): void {
  expect({ code: outcome.code, stderr: outcome.stderr }).toEqual({ code: 0, stderr: "" });
  expect(outcome.stdout).not.toContain(SECRET);
  expect(outcome.stdout.endsWith("\n")).toBe(true);
  const lines = outcome.stdout.split("\n").filter((line) => line.trim() !== "");
  expect(lines).toHaveLength(2);
  // Text-mode masking used to write tokens:[redacted], leaving exit 0 but invalid JSON.
  const records = lines.map((line) => JSON.parse(line) as DurableRunRecord);
  expect(records.map((record) => record.id)).toEqual(fixture.ordered.map((record) => record.id));
  const [numeric, text] = fixture.ordered;
  expect(records).toEqual([
    { ...numeric!, input: { ...numeric!.input, metadata: { tokens: "[redacted]", kind: "numeric" } } },
    {
      ...text!,
      agent: { ...text!.agent, id: "desk-[redacted]" },
      input: { ...text!.input, input: "text containing[redacted]" }
    }
  ]);
  expect(lines[0]).toContain('"tokens":"[redacted]"');
}

describe("runs export stdout classification", () => {
  it("promises JSON for explicit and default JSONL, not file export, human list, or help", () => {
    const cases: ReadonlyArray<readonly [readonly string[], boolean]> = [
      [["runs", "export"], true],
      [["runs", "export", "--format", "jsonl"], true],
      [["runs", "export", "--out", "export.jsonl"], false],
      [["runs", "list"], false],
      [["runs", "list", "--json"], true],
      [["runs", "export", "--help"], false],
      [["runs", "export", "-h"], false],
      [["runs", "help"], false]
    ];
    for (const [args, expected] of cases) expect(promisesJsonOutput(args), args.join(" ")).toBe(expected);
  });
});

// Like the other built-CLI integration suites, build dist before running this file.
describe("runs export JSONL masking through the built CLI", { timeout: 45_000 }, () => {
  beforeAll(async () => {
    await mkdir(SCRATCH, { recursive: true });
    root = await mkdtemp(path.join(SCRATCH, "runs-export-jsonl-masking-"));
  });

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it.each([
    ["explicit --format jsonl", ["--format", "jsonl"]],
    ["implicit default jsonl", []]
  ] as const)("keeps both records parseable and masks numeric and string collisions with %s", async (_name, flags) => {
    const fixture = await prepare();
    expectMaskedJsonl(await omega(fixture, ["export", "--run-store", fixture.file, ...flags]), fixture);
  });

  it("--out preserves exact unmasked file bytes and leaves stdout silent", async () => {
    const fixture = await prepare();
    const destination = path.join(fixture.dir, "export.jsonl");
    const outcome = await omega(fixture, ["export", "--run-store", fixture.file, "--format", "jsonl", "--out", destination]);
    expect(outcome).toEqual({ code: 0, stdout: "", stderr: "" });
    const expected = fixture.ordered.map((record) => `${JSON.stringify(record)}\n`).join("");
    expect(await readFile(destination)).toEqual(Buffer.from(expected, "utf8"));
    expect(expected).toContain('"tokens":12345678');
    expect(expected).toContain(`text containing${SECRET}`);
  });

  it("leaves list in human-readable text mode with ordinary text redaction", async () => {
    const fixture = await prepare();
    const outcome = await omega(fixture, ["list", "--run-store", fixture.file]);
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts).
    const expected = fixture.ordered.map((record) => [shortRunId(record.id), record.status,
      // Text mode consumes the minus sign as part of the whole signed numeric token.
      record.agent.id.replaceAll(`-${SECRET}`, "[redacted]"), expect.stringMatching(/^\d+[smhd] ago$/u), "unknown", "unknown"]);
    expect({ code: outcome.code, stderr: outcome.stderr }).toEqual({ code: 0, stderr: "" });
    const lines = outcome.stdout.split("\n");
    expect(lines[0]).toMatch(/^ID {2,}STATUS {2,}AGENT {2,}STARTED {2,}STEPS {2,}COST$/u);
    expect(lines.slice(1, -1).map((line) => line.split(/ {2,}/u))).toEqual(expected);
    expect(lines.at(-1)).toBe("");
    expect(outcome.stdout).not.toContain(SECRET);
  });

  it("exports an empty store as empty stdout, not a placeholder or JSON document", async () => {
    const fixture = await prepare(false);
    expect(await omega(fixture, ["export", "--run-store", fixture.file, "--format", "jsonl"]))
      .toEqual({ code: 0, stdout: "", stderr: "" });
  });
});
