// Tests of the population demo (examples/demos/rsi-d). No key and no network: the network guard
// blocks every non-loopback connection.
//
//   node --import tsx --test examples/demos/rsi-d/demo.test.ts
//
// 1. `--scripted` runs end to end and prints exactly the recorded transcript; every step's outcome is
//    asserted (kept only when the evaluator scores higher, the shared winners, the git generation).
// 2. `--live` with no model route refuses with NEEDS-MODEL-ROUTE before any call.
// 3. `--replay` with no recording refuses.
// 4. The record and replay plumbing round-trips, for both routes: `--live` pointed at a loopback stub
//    that speaks the Anthropic Messages (or the OpenAI Chat Completions) wire format records every
//    exchange, and `--replay` of that recording prints the same lines. The stub is a test double, not
//    a model; what it records goes to a temp file, never to fixtures/.
// 5. Replay serves each copy of a repeated request the reply its live copy got, in the order the copies
//    were sent (also when concurrent copies answered out of order), lets different requests come in any
//    order, never serves one request's reply to another, and fails when the run asks for a reply the
//    recording does not hold or leaves a recorded reply unused. A reply that only reasons, and a stream
//    that drops mid-body, replay as the live run saw them.
// 6. When fixtures/live-run.json exists (recorded by a real --live run), `--replay` of it prints the
//    recorded transcript line for line. Until then this test is skipped and says why.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { runAgent, type ModelProvider } from "@omega/core";
import { installNetworkGuard } from "@omega/core/testing";
import {
  DemoSetupError, LIVE_RUN_FIXTURE, REASONING_MARKER, ReplayDivergedError, codeOf, liveTransport, readRecording, replayTransport, runDemo, stripForFixture,
  type DemoResult, type ProviderKind
} from "./demo.ts";
import { CHECKS, START_SOURCE, nextScriptedEdit, scoreSource } from "./task.ts";

installNetworkGuard();

export const EXPECTED_SCRIPTED = [
  "setup: task parseDuration, 12 fixed checks; 3 islands (format, units, input); coder: scripted coder, no model",
  "setup: start version scores 2/12; a change is kept only if it scores higher",
  "epoch 0 format tried: allow spaces between parts; score 2/12 vs 2/12 -> DISCARDED (not higher)",
  "epoch 0 units  tried: add the minutes unit (m); score 3/12 vs 2/12 -> KEPT",
  "epoch 0 units  tried: add the hours unit (h); score 5/12 vs 3/12 -> KEPT",
  "epoch 0 units  tried: add the days unit (d); score 6/12 vs 5/12 -> KEPT",
  "epoch 0 input  tried: return null when the input is not a string; score 3/12 vs 2/12 -> KEPT",
  "epoch 0 input  tried: return null when no part was read; score 4/12 vs 3/12 -> KEPT",
  "epoch 0 input  tried: trim spaces around the text; score 5/12 vs 4/12 -> KEPT",
  "epoch 0 best per island: format 2/12, units 6/12, input 5/12",
  "epoch 1 format starts from the best version of island units (6/12)",
  "epoch 1 units  starts from the best version of island input (5/12)",
  "epoch 1 input  starts from the best version of island format (2/12)",
  "epoch 1 format tried: allow spaces between parts; score 7/12 vs 6/12 -> KEPT",
  "epoch 1 format tried: allow a leading + on each number; score 7/12 vs 7/12 -> DISCARDED (not higher)",
  "epoch 1 units  tried: add the minutes unit (m); score 6/12 vs 5/12 -> KEPT",
  "epoch 1 units  tried: add the hours unit (h); score 8/12 vs 6/12 -> KEPT",
  "epoch 1 units  tried: add the days unit (d); score 9/12 vs 8/12 -> KEPT",
  "epoch 1 input  tried: return null when the input is not a string; score 3/12 vs 2/12 -> KEPT",
  "epoch 1 input  tried: return null when no part was read; score 4/12 vs 3/12 -> KEPT",
  "epoch 1 input  tried: trim spaces around the text; score 5/12 vs 4/12 -> KEPT",
  "epoch 1 best per island: format 7/12, units 9/12, input 5/12",
  "epoch 2 format starts from the best version of island units (9/12)",
  "epoch 2 units  starts from the best version of island format (7/12)",
  "epoch 2 input  starts from its own best version (5/12)",
  "epoch 2 format tried: allow spaces between parts; score 10/12 vs 9/12 -> KEPT",
  "epoch 2 format tried: allow a leading + on each number; score 10/12 vs 10/12 -> DISCARDED (not higher)",
  "epoch 2 units  tried: store a minute as 100 seconds (a typo); score 4/12 vs 7/12 -> DISCARDED (not higher)",
  "epoch 2 input  tried: read units in any letter case; score 6/12 vs 5/12 -> KEPT",
  "epoch 2 input  tried: no edit left (resubmits the same version); score 6/12 vs 6/12 -> DISCARDED (not higher)",
  "epoch 2 best per island: format 10/12, units 7/12, input 6/12",
  "epoch 3 format starts from its own best version (10/12)",
  "epoch 3 units  starts from its own best version (9/12)",
  "epoch 3 input  starts from its own best version (6/12)",
  "epoch 3 format tried: allow decimal numbers such as 1.5; score 11/12 vs 10/12 -> KEPT",
  "epoch 3 format tried: allow a leading + on each number; score 11/12 vs 11/12 -> DISCARDED (not higher)",
  "epoch 3 units  tried: store a minute as 100 seconds (a typo); score 7/12 vs 9/12 -> DISCARDED (not higher)",
  "epoch 3 input  tried: no edit left (resubmits the same version); score 6/12 vs 6/12 -> DISCARDED (not higher)",
  "epoch 3 best per island: format 11/12, units 9/12, input 6/12",
  "population: global best by epoch 6/12 -> 9/12 -> 10/12 -> 11/12; stopped: epochs_exhausted",
  "population: best version scores 11/12; still fails: upper-case unit",
  "gate: 16 kept, all scored higher (16/16); 8 discarded, none scored higher (8/8) -> PASS",
  "git: branch duration-g1-0 forked from main; committed [winner] (candidates/winner.js); dropped [discarded] (its check did not pass)",
  "git: branch scores main 2/12, duration-g1-0 11/12; survivor: duration-g1-0",
  "model calls: 0 (cap 300)"
];

const quiet = () => {};

/** The outcome assertions every run must satisfy, whatever the coder proposed. */
function assertOutcomes(result: DemoResult) {
  for (const d of result.decisions) {
    // Recompute the scores here, independently of the demo's own bookkeeping.
    const after = scoreSource(d.source);
    assert.equal(after.passed, d.after, `the logged score of "${d.change}" is the evaluator's`);
    if (d.kept) assert.ok(after.loads && d.after > d.before, `kept "${d.change}" only because it scored higher`);
    else assert.ok(!(after.loads && d.after > d.before), `discarded "${d.change}" because it did not score higher`);
  }
  const series = result.fitnessByEpoch;
  assert.ok(series.every((f, i) => i === 0 || f >= series[i - 1]!), "the global best never gets worse");
  assert.equal(scoreSource(result.bestSource).passed, result.bestScore.passed);
  assert.equal(Math.round(series.at(-1)! * CHECKS.length), result.bestScore.passed, "the global best is the best version");
  assert.ok(result.lines.some((l) => /^gate: .* -> PASS$/.test(l)), "the gate line says PASS");
  assert.ok(result.modelCalls <= 300, "cost guard");
}

test("--scripted: three islands share winners and keep a change only when it scores higher", async () => {
  const result = await runDemo({ mode: "scripted", log: quiet });
  assert.deepEqual(result.lines, EXPECTED_SCRIPTED);
  assertOutcomes(result);

  const kept = result.decisions.filter((d) => d.kept);
  const discarded = result.decisions.filter((d) => !d.kept);
  assert.equal(kept.length, 16);
  assert.equal(discarded.length, 8);
  assert.ok(discarded.some((d) => d.after < d.before), "a change that scores lower is discarded");
  assert.ok(discarded.some((d) => d.after === d.before), "a change that scores the same is discarded");
  // Sharing: format's "spaces" edit scores no higher on its own start version, and is kept once the
  // island starts from the units island's winner.
  const spaces = result.decisions.filter((d) => d.island === "format" && d.change === "allow spaces between parts");
  assert.equal(spaces[0]!.kept, false);
  assert.equal(spaces[1]!.kept, true);
  assert.ok(result.lines.includes("epoch 1 format starts from the best version of island units (6/12)"));
  // The winner holds edits from all three islands.
  assert.match(result.bestSource, /edits: days, decimals, empty, guard, hours, minutes, spaces, trim/);
  assert.deepEqual(result.fitnessByEpoch.map((f) => Math.round(f * 12)), [6, 9, 10, 11]);
  assert.equal(result.stoppedReason, "epochs_exhausted");
  assert.deepEqual(result.git, { committed: ["winner"], dropped: ["discarded"], survivors: ["duration-g1-0"] });
  assert.equal(result.modelCalls, 0);
});

test("--scripted: the command prints the same lines", () => {
  const demo = new URL("./demo.ts", import.meta.url).pathname;
  const out = execFileSync(process.execPath, ["--import", "tsx", demo, "--scripted"], { encoding: "utf8" });
  assert.deepEqual(out.trimEnd().split("\n"), EXPECTED_SCRIPTED);
});

function withEnv<T>(values: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  const set = (vals: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(vals)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  set(values);
  return run().finally(() => set(saved));
}

const NO_ROUTE = {
  ANTHROPIC_API_KEY: undefined, ANTHROPIC_BASE_URL: undefined,
  OMEGA_MODEL_BASE_URL: undefined, OMEGA_MODEL_API_KEY: undefined, OMEGA_MODEL: undefined
};

test("--live with no model route refuses with NEEDS-MODEL-ROUTE before any call", async () => {
  await withEnv(NO_ROUTE, async () => {
    const lines: string[] = [];
    await assert.rejects(runDemo({ mode: "live", log: (l) => lines.push(l) }), (error: unknown) => {
      assert.ok(error instanceof DemoSetupError);
      assert.equal(error.message,
        "NEEDS-MODEL-ROUTE: --live needs OMEGA_MODEL_BASE_URL + OMEGA_MODEL (+ OMEGA_MODEL_API_KEY if the endpoint needs one) " +
        "or ANTHROPIC_BASE_URL + ANTHROPIC_API_KEY in the environment");
      return true;
    });
    assert.deepEqual(lines, [], "nothing ran");
  });
  await withEnv({ ...NO_ROUTE, OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1" }, async () => {
    await assert.rejects(runDemo({ mode: "live", log: quiet, provider: "openai-compatible" }),
      /^DemoSetupError: NEEDS-MODEL-ROUTE: --provider=openai-compatible needs OMEGA_MODEL in the environment$/);
  });
});

test("--replay with no recording refuses", async () => {
  const fixture = pathToFileURL(join(tmpdir(), "rsi-d-no-such-recording.json"));
  await assert.rejects(runDemo({ mode: "replay", log: quiet, fixture }), /no recorded live run at .*: run --live once/);
});

/** The reply text of the stub: the scripted island's next edit for the version in the request. */
function stubReplyText(body: Record<string, unknown>): string {
  const all = JSON.stringify(body);
  const island = all.includes("time units") ? "units" : all.includes("messy input") ? "input" : "format";
  const messages = body.messages as { role: string; content: unknown }[];
  // The first user message holds the version; a runtime follow-up (after a turn with no visible text) adds more.
  const user = messages.filter((m) => m.role === "user").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))[0] ?? "";
  const cur = JSON.parse(JSON.stringify(user.split("Current version:\n")[1] ?? "")).trim() as string;
  const next = nextScriptedEdit(island, cur);
  return next === undefined ? "```js\n" + cur + "\n```\nCHANGE: nothing left to change" : "```js\n" + next.source + "\n```\nCHANGE: " + next.note;
}

/**
 * A loopback test double of the Anthropic Messages and OpenAI Chat Completions APIs. With `vary`, the
 * first copy of each prompt gets a different answer than later copies, as a sampling model's would:
 * HTTP 500 for the units island, a reply with no code for the input island, and for the format
 * island the edit followed by `;` and a `//` comment. With `fault`, the first copy of each input-island
 * prompt is a streamed reply that holds only reasoning (`reasoning-only`), or a stream whose connection
 * drops after its first event (`cut`).
 */
async function startStub(options: { vary?: boolean; fault?: "reasoning-only" | "cut" } = {}): Promise<{ url: string; requests: { path: string; model: unknown; credential: boolean }[]; close(): Promise<void> }> {
  const requests: { path: string; model: unknown; credential: boolean }[] = [];
  const seen = new Map<string, number>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      const path = req.url ?? "";
      const credential = typeof req.headers["x-api-key"] === "string" || typeof req.headers.authorization === "string";
      requests.push({ path, model: body.model, credential });
      let text = stubReplyText(body);
      const prompt = JSON.stringify(body.messages);
      const copy = (seen.get(prompt) ?? 0) + 1;
      seen.set(prompt, copy);
      const firstInputPrompt = copy === 1 && JSON.stringify(body).includes("messy input") &&
        (body.messages as { role: string }[]).filter((m) => m.role === "user").length === 1;
      if (options.fault !== undefined && firstInputPrompt) {
        const anthropic = path.endsWith("/messages");
        const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
        const start = anthropic
          ? ev("message_start", { message: { id: "msg_stub_f", type: "message", role: "assistant", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } })
          : `data: ${JSON.stringify({ id: "chatcmpl-stub-f", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] })}\n\n`;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(start);
        if (options.fault === "cut") {
          setTimeout(() => res.destroy(), 20);
          return;
        }
        res.end(anthropic
          ? ev("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "" } }) +
            ev("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: "stub-reasoning-text" } }) +
            ev("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "stub-signature" } }) +
            ev("content_block_stop", { index: 0 }) +
            ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } }) + ev("message_stop", {})
          : `data: ${JSON.stringify({ id: "chatcmpl-stub-f", object: "chat.completion.chunk", choices: [{ index: 0, delta: { reasoning: "stub-reasoning-text" }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ id: "chatcmpl-stub-f", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
            "data: [DONE]\n\n");
        return;
      }
      if (options.vary === true && copy === 1) {
        const all = JSON.stringify(body);
        if (all.includes("time units")) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { type: "api_error", message: "stub: overloaded" } }));
          return;
        }
        if (all.includes("messy input")) text = "I would add a guard for non-strings.\nCHANGE: none";
        else text = text.replace(/\n```\n/, ";\n// done\n```\n");
      }
      const sse = (events: string[]) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const e of events) res.write(e);
        res.end();
      };
      if (path.endsWith("/messages")) {
        const message = {
          id: `msg_stub_${requests.length}`, type: "message", role: "assistant", model: body.model,
          content: [{ type: "thinking", thinking: "stub-reasoning-text", signature: "stub-signature" }, { type: "text", text }],
          stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10, service_tier: "stub-tier" }
        };
        if (body.stream !== true) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(message));
          return;
        }
        const ev = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify({ type, ...(data as object) })}\n\n`;
        sse([
          ev("message_start", { message: { ...message, content: [], stop_reason: null } }),
          ev("ping", {}),
          ev("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "" } }),
          ev("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: "stub-reasoning-text" } }),
          ev("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "stub-signature" } }),
          ev("content_block_stop", { index: 0 }),
          ev("content_block_start", { index: 1, content_block: { type: "text", text: "" } }),
          ev("content_block_delta", { index: 1, delta: { type: "text_delta", text } }),
          ev("content_block_stop", { index: 1 }),
          ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } }),
          ev("message_stop", {})
        ]);
        return;
      }
      const completion = {
        id: `chatcmpl-stub-${requests.length}`, object: "chat.completion", created: 0, model: body.model, provider: "stub-provider",
        choices: [{
          index: 0, finish_reason: "stop", native_finish_reason: "stop",
          message: { role: "assistant", content: text, reasoning: "stub-reasoning-text", reasoning_details: [{ type: "reasoning.text", text: "stub-reasoning-text" }] }
        }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20, cost: 0.0001, completion_tokens_details: { reasoning_tokens: 4 } }
      };
      if (body.stream !== true) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(completion));
        return;
      }
      const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({
        id: completion.id, object: "chat.completion.chunk", created: 0, model: body.model, provider: "stub-provider",
        choices: [{ index: 0, delta, finish_reason: finish }]
      })}\n\n`;
      sse([": STUB PROCESSING\n\n", chunk({ role: "assistant", content: "", reasoning: "stub-reasoning-text" }, null),
        chunk({ content: text }, null), chunk({}, "stop"), `data: ${JSON.stringify({
          id: completion.id, object: "chat.completion.chunk", created: 0, model: body.model, provider: "stub-provider", choices: [], usage: completion.usage
        })}\n\n`, "data: [DONE]\n\n"]);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return { url: `http://127.0.0.1:${address.port}`, requests, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

const ROUTES: { kind: ProviderKind; env: (url: string) => Record<string, string | undefined>; path: string; model: string; credential: boolean }[] = [
  {
    // As on a relay: no key in the environment, so no Authorization header is sent.
    kind: "openai-compatible",
    env: (url) => ({ ...NO_ROUTE, OMEGA_MODEL_BASE_URL: `${url}/v1`, OMEGA_MODEL: "stub/chat-model" }),
    path: "/v1/chat/completions",
    model: "stub/chat-model",
    credential: false
  },
  {
    kind: "anthropic",
    env: (url) => ({ ...NO_ROUTE, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "stub-placeholder" }),
    path: "/v1/messages",
    model: "claude-sonnet-5-5",
    credential: true
  }
];

/** Recorded reply bodies with the reasoning marker taken out: what is left must not mention reasoning. */
const withoutMarker = (bodies: string) =>
  bodies.replaceAll(`"reasoning":${JSON.stringify(REASONING_MARKER)}`, "").replaceAll(`"reasoning_content":${JSON.stringify(REASONING_MARKER)}`, "");

/** What the fixture must not keep: reasoning text, provider metadata, response ids, costs, the key. */
function assertStripped(fixtureText: string) {
  for (const banned of ["stub-reasoning-text", "stub-signature", "stub-provider", "stub-tier", "chatcmpl-stub", "msg_stub", "\"cost\"", "stub-placeholder", "STUB PROCESSING"]) {
    assert.ok(!fixtureText.includes(banned), `the fixture does not keep ${banned}`);
  }
  const bodies = (JSON.parse(fixtureText) as { exchanges: { response: { body: string } }[] }).exchanges.map((e) => e.response.body).join("\n");
  assert.ok(!withoutMarker(bodies).includes("reasoning"), "a reply keeps no reasoning, only the marker");
}

for (const route of ROUTES) {
  test(`record and replay round-trip (${route.kind}): --live against a loopback stub records every exchange, --replay reprints the run`, async () => {
    const stub = await startStub();
    const dir = mkdtempSync(join(tmpdir(), "rsi-d-recording-"));
    const fixture = pathToFileURL(join(dir, "live-run.json"));
    try {
      const live = await withEnv(route.env(stub.url), () => runDemo({ mode: "live", log: quiet, fixture }));
      assertOutcomes(live);
      assert.match(live.lines[0]!, new RegExp(`coder: live ${route.kind} model ${route.model}$`));
      assert.ok(live.modelCalls > 0 && live.modelCalls === stub.requests.length, "every model call reached the stub once");
      assert.ok(stub.requests.every((r) => r.path === route.path && r.model === route.model && r.credential === route.credential), "the route's wire, model and credential header");
      const recording = readRecording(fixture);
      assert.equal(recording.provider, route.kind);
      assert.equal(recording.model, route.model);
      assert.equal(recording.exchanges.length, live.modelCalls, "one recorded exchange per call");
      assert.deepEqual(recording.transcript, live.lines, "the recording keeps the live transcript");
      assertStripped(readFileSync(fixture, "utf8"));

      const replay = await withEnv(NO_ROUTE, () => runDemo({ mode: "replay", log: quiet, fixture }));
      assertOutcomes(replay);
      assert.match(replay.lines[0]!, new RegExp(`coder: replay of a recorded live run, ${route.kind} model ${route.model}$`));
      assert.deepEqual(replay.lines.slice(1), live.lines.slice(1), "the replay prints the live run's lines");
      assert.equal(replay.modelCalls, live.modelCalls);
      assert.equal(replay.unusedReplies, 0, "every recorded reply is used once");
      assert.match(live.lines.at(-1)!, /^model calls: \d+ \(cap 300\), failed 0 of \d+ coder requests$/);
    } finally {
      await stub.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

for (const route of ROUTES) {
  test(`replay keeps repeated prompts apart and replays failed calls (${route.kind})`, async () => {
    const stub = await startStub({ vary: true });
    const dir = mkdtempSync(join(tmpdir(), "rsi-d-recording-"));
    const fixture = pathToFileURL(join(dir, "live-run.json"));
    try {
      const live = await withEnv(route.env(stub.url), () => runDemo({ mode: "live", log: quiet, fixture }));
      assertOutcomes(live);
      assert.ok(live.lines.some((l) => /^epoch \d units  tried: model call failed \(HTTP 500\); score (\d+)\/12 vs \1\/12 -> DISCARDED \(not higher\)$/.test(l)),
        "a failed call is a discarded candidate, and the run goes on");
      assert.ok(live.lines.some((l) => /^epoch \d input  tried: none; score 0\/12 vs \d+\/12 -> DISCARDED \(does not load\)$/.test(l)),
        "a reply with no code does not load");
      assert.ok(live.lines.some((l) => /^epoch 0 format tried: allow spaces between parts; score 2\/12 vs 2\/12 -> DISCARDED \(not higher\)$/.test(l)),
        "a version ending in `;` and a `//` comment still loads");
      assert.ok(!live.lines.some((l) => /^epoch \d format .*does not load/.test(l)));
      assertStripped(readFileSync(fixture, "utf8"));
      const recording = readRecording(fixture);
      const keys = recording.exchanges.map((e) => e.requestDigest);
      assert.ok(new Set(keys).size < keys.length, "the run sent some prompt more than once");

      const replay = await withEnv(NO_ROUTE, () => runDemo({ mode: "replay", log: quiet, fixture }));
      assert.deepEqual(replay.lines.slice(1), live.lines.slice(1), "each copy of a prompt gets its own recorded reply");
      assert.equal(replay.unusedReplies, 0);
    } finally {
      await stub.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("a fixture keeps content, tool calls, finish reason and token counts, for JSON and event-stream replies", () => {
  const chatJson = stripForFixture("/v1/chat/completions", { status: 200, contentType: "application/json", body: JSON.stringify({
    id: "gen-1", provider: "P", model: "m", choices: [{ index: 0, finish_reason: "stop", native_finish_reason: "stop",
      message: { role: "assistant", content: "hi", reasoning: "R", reasoning_details: [{ text: "R" }], tool_calls: [{ id: "t", type: "function", function: { name: "f", arguments: "{}" } }] } }],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3, cost: 0.1 }
  }) });
  assert.deepEqual(JSON.parse(chatJson), {
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: "hi", tool_calls: [{ id: "t", type: "function", function: { name: "f", arguments: "{}" } }], reasoning: REASONING_MARKER }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 }
  });
  const chatSse = stripForFixture("/v1/chat/completions", { status: 200, contentType: "text/event-stream", body:
    ": PROCESSING\n\n" +
    `data: ${JSON.stringify({ id: "gen-1", provider: "P", choices: [{ index: 0, delta: { reasoning: "R" }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ id: "gen-1", provider: "P", choices: [{ index: 0, delta: { reasoning: "R2", reasoning_details: [{ text: "R2" }] }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ id: "gen-1", provider: "P", choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ id: "gen-1", choices: [], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3, cost: 0.1 } })}\n\n` +
    "data: [DONE]\n\n" });
  // The reasoning text is gone; its first chunk keeps the marker, so a replay still sees a reply that reasoned.
  assert.equal(chatSse,
    `data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { reasoning: REASONING_MARKER }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } })}\n\n` +
    "data: [DONE]\n\n");
  const deepseek = JSON.parse(stripForFixture("/v1/chat/completions", { status: 200, contentType: "application/json", body: JSON.stringify({
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi", reasoning_content: "R" } }]
  }) }));
  assert.deepEqual(deepseek.choices[0].message, { role: "assistant", content: "hi", reasoning_content: REASONING_MARKER });
  const anthropicJson = JSON.parse(stripForFixture("/v1/messages", { status: 200, contentType: "application/json", body: JSON.stringify({
    id: "msg_1", type: "message", role: "assistant", model: "m",
    content: [{ type: "thinking", thinking: "R", signature: "S" }, { type: "text", text: "hi" }],
    stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 2, service_tier: "x" }
  }) }));
  assert.deepEqual(anthropicJson, { type: "message", role: "assistant", content: [{ type: "text", text: "hi" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 2 } });
  const error = stripForFixture("/v1/chat/completions", { status: 429, contentType: "application/json", body: JSON.stringify({ error: { code: 429, message: "slow down", metadata: { provider_name: "P" } } }) });
  assert.deepEqual(JSON.parse(error), { error: { code: 429, message: "slow down" } });
});

test("the evaluator and the reply parser accept a trailing `;` or `//` comment", () => {
  const start = scoreSource(START_SOURCE);
  assert.deepEqual(scoreSource(`${START_SOURCE} // done`), start);
  assert.equal(codeOf("```js\n" + START_SOURCE + ";\n```\nCHANGE: x"), START_SOURCE);
  assert.equal(codeOf("```js\n" + START_SOURCE + ";\n// done\n```\nCHANGE: x"), START_SOURCE);
});

/** The ReplayDivergedError in `error` or its `cause` chain. */
function divergenceIn(error: unknown): Error | undefined {
  for (let e: unknown = error, depth = 0; e instanceof Error && depth < 8; e = e.cause, depth += 1) {
    if (e.name === "ReplayDivergedError") return e;
  }
  return undefined;
}

/**
 * A loopback Chat Completions stub for the transport tests. It answers the user text `X` with `X#<n>`
 * for the n-th copy it receives of that text. The first copy of `P` answers 150 ms late, so a second
 * copy sent after it answers first.
 */
async function startCopyStub(): Promise<{ url: string; received(count: number): Promise<void>; close(): Promise<void> }> {
  const seen = new Map<string, number>();
  let received = 0;
  const waiting: { count: number; resolve: () => void }[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw) as { stream?: boolean; messages: { role: string; content: unknown }[] };
      const prompt = String(body.messages.filter((m) => m.role === "user").at(-1)?.content ?? "");
      const copy = (seen.get(prompt) ?? 0) + 1;
      seen.set(prompt, copy);
      received += 1;
      for (const w of waiting.filter((w) => received >= w.count)) w.resolve();
      const text = `${prompt}#${copy}`;
      setTimeout(() => {
        if (body.stream !== true) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }] }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n` +
          `data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` + "data: [DONE]\n\n");
      }, prompt === "P" && copy === 1 ? 150 : 0);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    received: (count) => new Promise<void>((resolve) => (received >= count ? resolve() : waiting.push({ count, resolve }))),
    close: () => new Promise((resolve) => server.close(() => resolve()))
  };
}

const COPY_ROUTE = (url: string) => ({ ...NO_ROUTE, OMEGA_MODEL_BASE_URL: `${url}/v1`, OMEGA_MODEL: "stub/chat-model" });
/** One model call through the demo's transport, as the demo's coders make it. */
const ask = async (provider: ModelProvider, prompt: string): Promise<string> =>
  String((await runAgent({ name: "copy", instructions: "Reply.", model: provider.id }, prompt, { providers: [provider] })).content);

test("replay: copies of one request get their live replies in the order they were sent; different requests may come in any order", async () => {
  const stub = await startCopyStub();
  const dir = mkdtempSync(join(tmpdir(), "rsi-d-recording-"));
  const fixture = pathToFileURL(join(dir, "live-run.json"));
  try {
    const live = await withEnv(COPY_ROUTE(stub.url), async () => {
      const t = liveTransport(fixture, "openai-compatible");
      // Two copies of P in flight at once: the first is sent first and answers last. Q goes between them.
      const a = ask(t.provider, "P");
      await stub.received(1);
      const c = ask(t.provider, "Q");
      await stub.received(2);
      const b = ask(t.provider, "P");
      const got = { a: await a, b: await b, c: await c };
      const d = await ask(t.provider, "P");
      t.finish([]);
      return { ...got, d };
    });
    assert.deepEqual(live, { a: "P#1", b: "P#2", c: "Q#1", d: "P#3" });
    assert.equal(readRecording(fixture).exchanges.length, 4);

    const replay = await withEnv(NO_ROUTE, async () => {
      const t = replayTransport(fixture);
      // Another interleaving: Q first this time, then both copies of P at once, then the third.
      const c = await ask(t.provider, "Q");
      const [a, b] = await Promise.all([ask(t.provider, "P"), ask(t.provider, "P")]);
      const d = await ask(t.provider, "P");
      return { a, b, c, d, unused: t.unused() };
    });
    const { a, b, ...rest } = replay;
    const { a: liveA, b: liveB, ...liveRest } = live;
    assert.deepEqual(rest, { ...liveRest, unused: 0 });
    assert.deepEqual(new Set([a, b]), new Set([liveA, liveB]), "each copy of P gets one of its live replies");
  } finally {
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("replay: a request gets only its own recorded replies; a copy or a request the recording does not hold is a ReplayDivergedError", async () => {
  const stub = await startCopyStub();
  const dir = mkdtempSync(join(tmpdir(), "rsi-d-recording-"));
  const fixture = pathToFileURL(join(dir, "live-run.json"));
  try {
    await withEnv(COPY_ROUTE(stub.url), async () => {
      const t = liveTransport(fixture, "openai-compatible");
      assert.equal(await ask(t.provider, "Q"), "Q#1");
      assert.equal(await ask(t.provider, "P"), "P#1");
      assert.equal(await ask(t.provider, "Q"), "Q#2");
      t.finish([]);
    });
    await withEnv(NO_ROUTE, async () => {
      const t = replayTransport(fixture);
      assert.equal(await ask(t.provider, "P"), "P#1");
      // P was recorded once: a second copy must not get Q's reply (Q still has two).
      await assert.rejects(ask(t.provider, "P"), (error: unknown) => {
        const diverged = divergenceIn(error);
        assert.ok(diverged !== undefined, `a ReplayDivergedError, not ${String(error)}`);
        assert.match(diverged.message, /^replay: call 2 is copy 2 of request sha256:[0-9a-f]{12}, but the recording holds 1 copy of it; the run diverged from the recording$/);
        return true;
      });
      await assert.rejects(ask(t.provider, "R"), (error: unknown) => {
        const diverged = divergenceIn(error);
        assert.ok(diverged !== undefined, `a ReplayDivergedError, not ${String(error)}`);
        assert.match(diverged.message, /^replay: call 3 sends request sha256:[0-9a-f]{12}, which the recording does not hold \(it holds 2 requests, 3 replies\); the run diverged from the recording$/);
        return true;
      });
      assert.equal(await ask(t.provider, "Q"), "Q#1", "the failed calls took none of Q's replies");
      assert.equal(await ask(t.provider, "Q"), "Q#2");
      assert.equal(t.unused(), 0);
    });
  } finally {
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A --live run against the loopback stub (OpenAI-compatible route) that records to a temp fixture. */
async function recordStubRun(dir: string, options: Parameters<typeof startStub>[0] = {}, route = ROUTES[0]!): Promise<{ fixture: URL; live: DemoResult }> {
  const stub = await startStub(options);
  const fixture = pathToFileURL(join(dir, "live-run.json"));
  try {
    const live = await withEnv(route.env(stub.url), () => runDemo({ mode: "live", log: quiet, fixture }));
    return { fixture, live };
  } finally {
    await stub.close();
  }
}

test("a fixture names each request by its sha256 digest (`requestDigest`, `sha256:<hex>`); a fixture with the older `key` field still replays", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rsi-d-recording-"));
  try {
    const { fixture, live } = await recordStubRun(dir, { vary: true });
    const raw = JSON.parse(readFileSync(fixture, "utf8")) as { exchanges: Record<string, unknown>[] };
    for (const e of raw.exchanges) {
      assert.match(String(e.requestDigest), /^sha256:[0-9a-f]{64}$/);
      assert.equal(e.key, undefined, "no `key` field");
    }
    const legacy = { ...raw, exchanges: raw.exchanges.map(({ requestDigest, ...rest }) => ({ key: String(requestDigest).slice("sha256:".length), ...rest })) };
    writeFileSync(fixture, JSON.stringify(legacy));
    const replay = await withEnv(NO_ROUTE, () => runDemo({ mode: "replay", log: quiet, fixture }));
    assert.deepEqual(replay.lines.slice(1), live.lines.slice(1));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("replay: a run that leaves a recorded reply unused fails with ReplayDivergedError", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rsi-d-recording-"));
  try {
    const { fixture } = await recordStubRun(dir);
    const raw = JSON.parse(readFileSync(fixture, "utf8")) as { exchanges: unknown[] };
    // One more copy of the first request than the run will ask for.
    writeFileSync(fixture, JSON.stringify({ ...raw, exchanges: [...raw.exchanges, raw.exchanges[0]] }));
    await assert.rejects(withEnv(NO_ROUTE, () => runDemo({ mode: "replay", log: quiet, fixture })), (error: unknown) => {
      assert.ok(error instanceof ReplayDivergedError, `a ReplayDivergedError, not ${String(error)}`);
      assert.match(error.message, /^replay: the run ended with 1 recorded reply unused \(request sha256:[0-9a-f]{12} x1\); the run diverged from the recording$/);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const route of ROUTES) {
  for (const fault of ["reasoning-only", "cut"] as const) {
    test(`replay matches a live run with a ${fault === "cut" ? "stream that drops mid-body" : "reply that holds only reasoning"} (${route.kind})`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "rsi-d-recording-"));
      try {
        const { fixture, live } = await recordStubRun(dir, { fault }, route);
        assertOutcomes(live);
        if (fault === "cut") {
          assert.ok(live.lines.some((l) => /^epoch \d input  tried: model call failed \(network or provider error\); /.test(l)), "the dropped stream is a failed call");
        } else {
          assert.ok(live.modelCalls > live.coderRequests, "the runtime asked again after a turn with only reasoning");
        }
        assertStripped(readFileSync(fixture, "utf8"));
        assert.equal(readRecording(fixture).exchanges.length, live.modelCalls, "one recorded exchange per call");
        const replay = await withEnv(NO_ROUTE, () => runDemo({ mode: "replay", log: quiet, fixture }));
        assert.deepEqual(replay.lines.slice(1), live.lines.slice(1));
        assert.equal(replay.modelCalls, live.modelCalls);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
}

test(
  "--replay of the recorded live run (fixtures/live-run.json) prints its transcript line for line",
  { skip: existsSync(LIVE_RUN_FIXTURE) ? false : "no live recording yet: --live needs a model route (NEEDS-MODEL-ROUTE)" },
  async () => {
    const recording = readRecording(LIVE_RUN_FIXTURE);
    const bodies = withoutMarker(recording.exchanges.map((e) => e.response.body).join("\n"));
    for (const banned of ["\"reasoning", "\"provider\":", "\"cost\"", "\"id\":", "\"model\":"]) {
      assert.ok(!bodies.includes(banned), `the recorded replies keep no ${banned}`);
    }
    const result = await withEnv(NO_ROUTE, () => runDemo({ mode: "replay", log: quiet }));
    assertOutcomes(result);
    assert.deepEqual(result.lines.slice(1), recording.transcript.slice(1), "every step of the live run, in order");
    assert.equal(result.modelCalls, recording.exchanges.length, "one call per recorded reply");
    assert.equal(result.unusedReplies, 0, "every recorded reply is used once");
  }
);
