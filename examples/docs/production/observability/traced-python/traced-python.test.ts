// The Python tracing page runs the checkout's real omega_client with no key and no network: drive.py runs
// traced_in_process.py, the standalone script prints the same lines, and the spans it writes to a file are read back
// by the built `omega trace` commands.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const EXAMPLE = fileURLToPath(new URL("./traced_in_process.py", import.meta.url));
const DRIVER = fileURLToPath(new URL("./drive.py", import.meta.url));
const SRC = fileURLToPath(new URL("../../../../../sdks/python/omega_client/src/", import.meta.url));
const CLI = fileURLToPath(new URL("../../../../../packages/cli/dist/index.js", import.meta.url));
const OUTPUT = ["Order A-1042 has shipped.", "  openai.chat.completions.create OK (18 in, 6 out)", "answer OK"];
const scratch = mkdtempSync(join(tmpdir(), "docs-traced-python-"));
after(() => { rmSync(scratch, { recursive: true, force: true }); });

interface Run { readonly code: number | null; readonly stdout: string; readonly stderr: string }

function run(command: string, args: readonly string[], env: NodeJS.ProcessEnv = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: { PATH: process.env.PATH ?? "", ...env }, timeout: 60_000 });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => { resolve({ code, stdout, stderr }); });
  });
}

test("the page's command prints the page's output", async () => {
  const done = await run("python3", ["-I", DRIVER]);
  assert.equal(done.code, 0, done.stderr);
  assert.deepEqual(done.stdout.trimEnd().split("\n"), OUTPUT);
});

test("the example runs as a script once omega_client is importable", async () => {
  const done = await run("python3", [EXAMPLE], { PYTHONPATH: SRC, PYTHONDONTWRITEBYTECODE: "1" });
  assert.equal(done.code, 0, done.stderr);
  assert.deepEqual(done.stdout.trimEnd().split("\n"), OUTPUT);
});

test("the spans written to a file are read back by omega trace, the generation under the answer", async () => {
  const file = join(scratch, "spans.json");
  const written = await run("python3", ["-I", DRIVER, file]);
  assert.equal(written.code, 0, written.stderr);
  assert.deepEqual(written.stdout.trimEnd().split("\n"), ["openai.chat.completions.create OK", "answer OK"]);
  const events = JSON.parse(readFileSync(file, "utf8")) as { traceId: string; kind: string; data: { name: string; spanId: string; parentSpanId?: string; durationMs: number } }[];
  assert.deepEqual(events.map((event) => event.data.name), ["openai.chat.completions.create", "answer"]);
  assert.ok(events.every((event) => event.kind === "span.custom" && event.traceId === events[0]!.traceId));
  assert.equal(events[0]!.data.parentSpanId, events[1]!.data.spanId);

  const listed = await run(process.execPath, [CLI, "trace", "list", "--trace-file", file]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, new RegExp(events[0]!.traceId));
  const get = [CLI, "trace", "get", events[0]!.traceId, "--trace-file", file];
  const text = await run(process.execPath, get);
  assert.equal(text.code, 0, text.stderr);
  assert.equal(text.stdout, [
    `answer  OK  ${events[1]!.data.durationMs} ms`,
    `  openai.chat.completions.create  OK  ${events[0]!.data.durationMs} ms`, ""
  ].join("\n"));
  const json = await run(process.execPath, [...get, "--json"]);
  assert.equal(json.code, 0, json.stderr);
  const trace = JSON.parse(json.stdout) as { events: typeof events };
  assert.deepEqual(trace.events.map((event) => event.data).sort((a, b) => a.name.localeCompare(b.name)),
    [events[1]!.data, events[0]!.data]);
});

test("the page's step 3 command writes the spans and reads them back", async () => {
  const file = join(scratch, "step3.json");
  const done = await run("python3", [EXAMPLE, file], { PYTHONPATH: SRC, PYTHONDONTWRITEBYTECODE: "1" });
  assert.equal(done.code, 0, done.stderr);
  assert.deepEqual(done.stdout.trimEnd().split("\n"), ["openai.chat.completions.create OK", "answer OK"]);
});

test("shown Python lines stay within 100 characters", () => {
  for (const line of readFileSync(EXAMPLE, "utf8").split("\n")) assert.ok(line.length <= 100, line);
});
