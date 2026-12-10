// Stream tokens: the handlers write the tool call, the finished tool and the answer piece by piece,
// in run order; "required" refuses a provider that cannot stream; the trace sink keeps the default
// trace file.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { echoModel, runAgent, type TraceEvent } from "@omega/core";
import { ANSWER, main as check, runChecked } from "./stream-tokens-check.ts";
import { streamToTerminal, toolsToTerminal } from "./stream-tokens.ts";

test("the terminal gets the tool call, the finished tool, then the answer in pieces", async () => {
  const { result, requests, pieces } = await runChecked();
  assert.deepEqual(pieces, [
    '[calls get_weather {"city":"Lisbon"}]\n',
    "[get_weather done]\n",
    "In Lisbon today it is",
    " sunny and 24 degrees.",
    "\n"
  ]);
  assert.equal(pieces.slice(2, 4).join(""), result.content, "the deltas spell the whole answer");
  assert.equal(result.content, ANSWER);
  assert.deepEqual(requests.map((request) => request.view.stream), [true, true]);
});

test("the check script prints what the terminal shows", async (t) => {
  const written: string[] = [];
  t.mock.method(process.stdout, "write", (chunk: string) => {
    written.push(chunk);
    return true;
  });
  const log = t.mock.method(console, "log", () => {});
  await check();
  t.mock.restoreAll();
  assert.equal(written.join(""), `[calls get_weather {"city":"Lisbon"}]\n[get_weather done]\n${ANSWER}\n`);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["(the answer arrived in 2 pieces)"]);
});

test('streaming: "required" refuses a provider without stream() before calling it', async () => {
  const pieces: string[] = [];
  await assert.rejects(
    runAgent(
      { name: "Helper", instructions: "Answer.", model: "openai:gpt-4o-mini" },
      "Hi",
      {
        providers: [echoModel("openai:gpt-4o-mini")],
        streaming: "required",
        run: { onModelStreamEvent: streamToTerminal((text) => pieces.push(text)) }
      }
    ),
    { message: "Model provider openai:gpt-4o-mini does not support streaming." }
  );
  assert.equal(pieces.length, 0);

  const quiet = await runAgent(
    { name: "Helper", instructions: "Answer.", model: "openai:gpt-4o-mini" },
    "Hi",
    {
      providers: [echoModel("openai:gpt-4o-mini")],
      run: { onModelStreamEvent: streamToTerminal((text) => pieces.push(text)) }
    }
  );
  assert.equal(quiet.content, "Echo: Hi");
  assert.deepEqual(pieces, ["Echo: Hi", "\n"], "without required, a provider that cannot stream sends its whole answer as one delta");
});

test("a failed tool is reported as failed", async () => {
  const lines: string[] = [];
  const sink = toolsToTerminal((text) => lines.push(text));
  const event = { kind: "tool.finished", data: { name: "get_weather", ok: false } } as unknown as TraceEvent;
  await sink.record(event);
  assert.deepEqual(lines, ["[get_weather failed]\n"]);
});

test("the trace sink keeps the default trace file when OMEGA_TRACE_FILE is set", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hm2-trace-"));
  const file = join(dir, "trace.json");
  process.env.OMEGA_TRACE_FILE = file;
  try {
    await runChecked();
    assert.equal(existsSync(file), true);
    const kinds = (JSON.parse(readFileSync(file, "utf8")) as { kind: string }[]).map((event) => event.kind);
    assert.ok(kinds.includes("tool.finished"));
    assert.ok(kinds.includes("model.stream.delta"));
  } finally {
    delete process.env.OMEGA_TRACE_FILE;
    rmSync(dir, { recursive: true, force: true });
  }
});
