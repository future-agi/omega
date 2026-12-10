// Runs the RSI demo (part b) end to end with --replay: the shipped `omega` CLI, served the model replies
// recorded from the --live run in fixtures/live-run.json. No network and no key.
//   node --import tsx --test examples/demos/rsi-b/demo.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BAR,
  FIXTURE,
  MAX_MODEL_CALLS,
  OMEGA_CLI,
  REASONING_PLACEHOLDER,
  REPEATS,
  ReplayQueues,
  checkLine,
  main,
  parseOptimize,
  readFixture,
  replyReportsError,
  requestDigest,
  stripReply,
  type CandidateScore,
  type Exchange,
  type Fixture
} from "./demo.ts";
import { domainAllowed, domainsIn, fixtureRefusedDomains, refusedDomains, replyText } from "./fixture-domains.ts";

const DOMAIN_CHECK = fileURLToPath(new URL("./fixture-domains.ts", import.meta.url));

const byId = (candidates: unknown, id: string): CandidateScore => {
  const found = (candidates as CandidateScore[]).find((c) => c.id === id);
  assert.ok(found, `candidate ${id} was scored`);
  return found;
};

test("the built omega CLI and the recorded live run are present", () => {
  assert.ok(existsSync(OMEGA_CLI), `build the CLI first (pnpm --filter @omega/cli... build): ${OMEGA_CLI}`);
  assert.ok(existsSync(FIXTURE), `recorded live run: ${FIXTURE}`);
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture;
  assert.ok(fixture.provider === "anthropic" || fixture.provider === "chat-completions");
  assert.ok(fixture.model.length > 0);
  assert.ok(fixture.exchanges.length > 0 && fixture.exchanges.length <= MAX_MODEL_CALLS);
  for (const exchange of fixture.exchanges) {
    // Captured from the endpoint in its own wire format, keyed by the request omega sent.
    assert.equal(exchange.response.status, 200);
    assert.equal((exchange.request.body as { model?: unknown }).model, fixture.model);
    assert.match(exchange.requestDigest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(exchange.requestDigest, requestDigest(exchange.request.body));
    // Only what replay needs: no reasoning text, provider name, response id or cost. Where the model
    // reasoned, the reply keeps only the placeholder, so omega takes the same path on replay.
    assert.doesNotMatch(exchange.response.body, /"(reasoning_content|reasoning_details|provider|cost|signature)":/);
    assert.doesNotMatch(exchange.response.body, /"type":"(redacted_thinking|ping|signature_delta)"/);
    for (const match of exchange.response.body.matchAll(/"(reasoning|thinking)":("(?:[^"\\]|\\.)*")/g)) {
      assert.ok(match[2] === `"${REASONING_PLACEHOLDER}"` || match[2] === '""', `reasoning text kept: ${match[0].slice(0, 80)}`);
    }
    assert.doesNotMatch(JSON.stringify(exchange.request.body), /"(reasoning|reasoning_content|reasoning_details)":|"type":"(redacted_)?thinking"/);
    for (const data of exchange.response.body.split("\n").filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")) {
      const event = JSON.parse(data.slice(6)) as Record<string, unknown>;
      if (fixture.provider === "chat-completions") {
        assert.ok(Object.keys(event).every((key) => key === "choices" || key === "usage"), data);
      } else if (event.type === "message_start") {
        assert.ok(Object.keys(event.message as object).every((key) => ["type", "role", "model", "content", "stop_reason", "stop_sequence", "usage"].includes(key)), data);
      }
    }
    if (fixture.provider === "anthropic") {
      // Anthropic Messages: POST /v1/messages, answered with server-sent events.
      assert.equal(exchange.request.path, "/v1/messages");
      assert.match(exchange.response.contentType, /^text\/event-stream/);
      assert.match(exchange.response.body, /^event: message_start/m);
      assert.match(exchange.response.body, /^event: message_stop/m);
    } else {
      // OpenAI-compatible: POST /chat/completions, answered with `data:` chunks or one JSON body.
      assert.equal(exchange.request.path, "/chat/completions");
      assert.ok(/^data: /m.test(exchange.response.body) || /"choices"/.test(exchange.response.body));
    }
  }
  // Every hostname and email domain the model wrote is a reserved example name (see fixture-domains.ts).
  assert.deepEqual(fixtureRefusedDomains(fixture), []);
});

test("parseOptimize reads the per-candidate lines omega optimize prints", () => {
  const parsed = parseOptimize(
    "Selected: current score=0.000\n\n- current: failed score=0.000; violations: score 0.000 below minScore 0.900\n- best: passed score=1.000\n"
  );
  assert.equal(parsed.selected, "current");
  assert.deepEqual(parsed.candidates, [
    { id: "current", passed: false, score: 0, violations: "score 0.000 below minScore 0.900" },
    { id: "best", passed: true, score: 1, violations: "" }
  ]);
});

test("step 7 says what omega eval returned and how the bar decided: below, exactly on and above it", () => {
  const base = { cases: 10, expectedCases: 10, erroredCases: 0 };
  // On the bar, with one case failed: omega eval exits 1, and score >= bar keeps the spec. Never "Clears" beside exit 1.
  assert.equal(
    checkLine({ ...base, score: 0.9, passedCases: 9, exit: 1, kept: true }, 0.9),
    "Check: omega eval on the selected spec scored 0.90 (9/10; exit 1: 1 case failed). " +
      "Bar as in minScore, score >= 0.90: 0.90 = 0.90, kept as omega.agent.json."
  );
  assert.equal(
    checkLine({ ...base, score: 1, passedCases: 10, exit: 0, kept: true }, 0.9),
    "Check: omega eval on the selected spec scored 1.00 (10/10; exit 0: every case passed). " +
      "Bar as in minScore, score >= 0.90: 1.00 > 0.90, kept as omega.agent.json."
  );
  assert.equal(
    checkLine({ ...base, score: 0.8, passedCases: 8, exit: 1, kept: false }, 0.9),
    "Check: omega eval on the selected spec scored 0.80 (8/10; exit 1: 2 cases failed). " +
      "Bar as in minScore, score >= 0.90: 0.80 < 0.90, omega.agent.json unchanged."
  );
  assert.match(
    checkLine({ ...base, score: 0.9, passedCases: 9, cases: 10, erroredCases: 1, exit: 1, kept: false }, 0.9),
    /0\.90 = 0\.90, but 1 errored: omega\.agent\.json unchanged\.$/
  );
});

test("--replay: every step of the story holds, with the recorded replies", { timeout: 240_000 }, async () => {
  const lines: string[] = [];
  const result = await main({ mode: "replay", print: (line) => lines.push(line) });
  const step = (id: string) => {
    const found = result.steps.find((s) => s.id === id);
    assert.ok(found, `step ${id} ran; output:\n${lines.join("\n")}`);
    assert.equal(found.ok, true, found.line);
    return found;
  };

  assert.equal(step("setup").data.cases, 10);

  // a. Run 1 scores three versions; the weak one is clearly behind, the near miss is high but under the bar.
  // a. Every version answered every question REPEATS times.
  assert.ok((step("run-1-scores").data.calls as number) >= 3 * 10 * REPEATS);
  assert.ok((step("run-2-scores").data.calls as number) >= 4 * 10 * REPEATS);
  const run1 = step("run-1-scores").data.candidates;
  assert.ok(byId(run1, "current").score < 0.5);
  assert.ok(byId(run1, "billing-facts").score < byId(run1, "most-facts").score);
  const nearMiss = step("run-1-bar").data.score as number;
  assert.ok(nearMiss >= 0.6 && nearMiss < BAR);

  // b. No version clears the bar: the current version is kept, and the CI-style exit code is 1.
  assert.deepEqual(step("run-1-kept").data, { selected: "current", exit: 1 });

  // b. Run 2 adds a version that clears the bar: it is selected, exit 0.
  const run2 = step("run-2-scores").data.candidates;
  assert.ok(byId(run2, "all-facts").score >= BAR);
  const selected = step("run-2-selected").data;
  assert.equal(selected.selected, "all-facts");
  assert.equal(selected.exit, 0);

  // c. The selected spec clears the bar once more on a fresh run, and replaces the current spec.
  const check = step("check-and-keep").data;
  assert.equal(check.kept, true);
  assert.equal(check.cases, 10);
  assert.ok((check.score as number) >= BAR);
  // The line states omega eval's exit and the >= bar the demo kept on; it never says "Clears" beside exit 1.
  const checkStep = step("check-and-keep");
  assert.match(checkStep.line, /Bar as in minScore, score >= 0\.90: \d\.\d\d [=>] 0\.90, kept as omega\.agent\.json\.  PASS$/);
  assert.match(checkStep.line, check.exit === 0 ? /exit 0: every case passed/ : /exit 1: \d+ cases? failed/);
  assert.doesNotMatch(checkStep.line, /Clears/);

  assert.equal(result.steps.length, 7);
  assert.equal(result.exitCode, 0);
  assert.ok(result.modelCalls > 0 && result.modelCalls <= MAX_MODEL_CALLS);
  // Replay asked for every recorded reply, once.
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture;
  assert.equal(result.modelCalls, fixture.exchanges.length);
  assert.match(lines.at(-1) ?? "", /^Model calls: \d+ \(cost guard 300\)\. Mode: replay\. Steps passed: 7\/7\.$/);
  for (const line of lines) assert.doesNotMatch(line, /^(ERROR|ABORT)/);
});

test("stripReply keeps the answer, a reasoning placeholder and refusals, and drops reasoning text and metadata", () => {
  const chunk = (body: object) => `data: ${JSON.stringify(body)}\n\n`;
  const chat = stripReply(
    "chat-completions",
    "text/event-stream",
    ": OPENROUTER PROCESSING\n\n" +
      chunk({ id: "gen-1", provider: "DeepSeek", choices: [{ index: 0, delta: { role: "assistant", content: null, reasoning: "secret plan", reasoning_details: [{ text: "secret plan" }] } }] }) +
      chunk({ id: "gen-1", choices: [{ index: 0, delta: { content: "Hi", refusal: null }, finish_reason: "stop" }] }) +
      chunk({ id: "gen-1", choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4, cost: 0.01 } }) +
      "data: [DONE]\n\n"
  );
  assert.doesNotMatch(chat, /secret plan|DeepSeek|gen-1|cost|OPENROUTER/);
  assert.match(chat, /"reasoning":"\[omitted\]"/);
  assert.match(chat, /"content":"Hi"/);
  assert.match(chat, /"refusal":null/);
  assert.match(chat, /data: \[DONE\]/);

  const event = (type: string, body: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`;
  const anthropic = stripReply(
    "anthropic",
    "text/event-stream",
    event("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], usage: { input_tokens: 1, output_tokens: 1 } } }) +
      event("ping", {}) +
      event("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "" } }) +
      event("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: "secret plan" } }) +
      event("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "sig" } }) +
      event("content_block_stop", { index: 0 }) +
      event("content_block_start", { index: 1, content_block: { type: "text", text: "" } }) +
      event("content_block_delta", { index: 1, delta: { type: "text_delta", text: "Hi" } }) +
      event("content_block_stop", { index: 1 }) +
      event("message_stop", {})
  );
  assert.doesNotMatch(anthropic, /secret plan|msg_1|"sig"|ping|signature/);
  assert.match(anthropic, /"thinking":"\[omitted\]"/);
  assert.match(anthropic, /"index":1,"delta":\{"type":"text_delta","text":"Hi"\}/);
});

test("a 200 reply that reports an error is a failure, not a recording", () => {
  assert.equal(replyReportsError("text/event-stream", 'data: {"error":{"code":502},"choices":[{"finish_reason":"error"}]}\n\n'), true);
  assert.equal(replyReportsError("text/event-stream", 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\n'), true);
  assert.equal(replyReportsError("text/event-stream", 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'), false);
});

/**
 * A scripted chat-completions endpoint on 127.0.0.1. Each answer repeats the system prompt, so a version
 * scores exactly the facts its instructions state, and names which copy of an identical request it is,
 * so the repeats get different replies. The "third time" question first calls the `remember` tool: omega
 * runs it and sends its result back, and that result holds a memory id omega makes new on every run.
 * `extra` is added to every answer (a stub of a model that invents contact points).
 */
async function scriptedEndpoint(extra = ""): Promise<{ url: string; close(): Promise<void> }> {
  const copies = new Map<string, number>();
  const server = createServer((req, res) => {
    let text = "";
    req.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
    req.on("end", () => {
      const body = JSON.parse(text) as { messages: { role: string; content: unknown }[] };
      const copy = (copies.get(text) ?? 0) + 1;
      copies.set(text, copy);
      const last = body.messages.at(-1)!;
      const system = body.messages.filter((m) => m.role === "system").map((m) => String(m.content)).join(" ");
      const chunk = (delta: object, finish: string | null = null) =>
        `data: ${JSON.stringify({ id: "gen-stub", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (last.role === "user" && /third time/.test(String(last.content))) {
        const args = JSON.stringify({ content: "Customer reports the same break a third time", tags: ["escalation"] });
        res.write(chunk({ role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_${copy}`, type: "function", function: { name: "remember", arguments: args } }] }));
        res.write(chunk({}, "tool_calls"));
      } else {
        res.write(chunk({ role: "assistant", content: `Copy ${copy}. ${system}${extra}` }));
        res.write(chunk({}, "stop"));
      }
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

test("--live then --replay on a local scripted endpoint: a fresh memory id and repeated identical requests replay", { timeout: 240_000 }, async () => {
  assert.ok(existsSync(OMEGA_CLI), `build the CLI first (pnpm --filter @omega/cli... build): ${OMEGA_CLI}`);
  const endpoint = await scriptedEndpoint();
  const dir = mkdtempSync(join(tmpdir(), "omega-rsi-b-roundtrip-"));
  const fixture = join(dir, "live-run.json");
  const names = ["OMEGA_MODEL_BASE_URL", "OMEGA_MODEL", "OMEGA_MODEL_API_KEY"] as const;
  const saved = names.map((name) => process.env[name]);
  try {
    Object.assign(process.env, { OMEGA_MODEL_BASE_URL: endpoint.url, OMEGA_MODEL: "stub-model", OMEGA_MODEL_API_KEY: "stub-no-key" });
    const liveLines: string[] = [];
    const live = await main({ mode: "live", provider: "chat-completions", fixture, print: (line) => liveLines.push(line) });
    assert.equal(live.exitCode, 0, liveLines.join("\n"));
    const recorded = JSON.parse(readFileSync(fixture, "utf8")) as Fixture;
    // The recording holds what this test is about: tool results with a memory id, and identical requests.
    assert.ok(recorded.exchanges.some((e) => /mem_[0-9a-f-]{36}/.test(JSON.stringify(e.request.body))), "a remember result was recorded");
    const bodies = recorded.exchanges.map((e) => JSON.stringify(e.request.body));
    assert.ok(new Set(bodies).size < bodies.length, "identical requests were recorded");

    const replayLines: string[] = [];
    const replay = await main({ mode: "replay", fixture, print: (line) => replayLines.push(line) });
    assert.equal(replay.exitCode, 0, replayLines.join("\n"));
    assert.equal(replay.modelCalls, recorded.exchanges.length);
    assert.deepEqual(replay.steps.map((s) => s.line), live.steps.map((s) => s.line));
    for (const line of replayLines) assert.doesNotMatch(line, /^(ERROR|ABORT)/);
    // The answers repeat the instructions, whose only domain is brightdesk.example: the domain check passes.
    const check = spawnSync(process.execPath, ["--import", "tsx", DOMAIN_CHECK, fixture], { encoding: "utf8" });
    assert.equal(check.status, 0, check.stdout + check.stderr);
    assert.equal(check.stdout, `FIXTURE-DOMAINS-OK ${recorded.exchanges.length} replies\n`);
  } finally {
    names.forEach((name, i) => (saved[i] === undefined ? delete process.env[name] : (process.env[name] = saved[i])));
    await endpoint.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--live on a stub that invents contact points on brightdesk.com: the domain check refuses the fixture", { timeout: 240_000 }, async () => {
  assert.ok(existsSync(OMEGA_CLI), `build the CLI first (pnpm --filter @omega/cli... build): ${OMEGA_CLI}`);
  const endpoint = await scriptedEndpoint(" See status.brightdesk.com, or write to billing@brightdesk.com.");
  const dir = mkdtempSync(join(tmpdir(), "omega-rsi-b-domains-"));
  const fixture = join(dir, "live-run.json");
  const names = ["OMEGA_MODEL_BASE_URL", "OMEGA_MODEL", "OMEGA_MODEL_API_KEY"] as const;
  const saved = names.map((name) => process.env[name]);
  try {
    Object.assign(process.env, { OMEGA_MODEL_BASE_URL: endpoint.url, OMEGA_MODEL: "stub-model", OMEGA_MODEL_API_KEY: "stub-no-key" });
    const lines: string[] = [];
    await main({ mode: "live", provider: "chat-completions", fixture, print: (line) => lines.push(line) });
    assert.ok(existsSync(fixture), lines.join("\n"));
    const recorded = JSON.parse(readFileSync(fixture, "utf8")) as Fixture;
    assert.deepEqual(fixtureRefusedDomains(recorded), ["status.brightdesk.com", "brightdesk.com"]);
    // The command record.sh runs: one line per domain, the domain only, and a non-zero exit.
    const check = spawnSync(process.execPath, ["--import", "tsx", DOMAIN_CHECK, fixture], { encoding: "utf8" });
    assert.equal(check.status, 1);
    assert.equal(check.stdout, "FIXTURE-DOMAIN-REFUSED status.brightdesk.com\nFIXTURE-DOMAIN-REFUSED brightdesk.com\n");
    assert.doesNotMatch(check.stdout + check.stderr, /billing@|See status/);
  } finally {
    names.forEach((name, i) => (saved[i] === undefined ? delete process.env[name] : (process.env[name] = saved[i])));
    await endpoint.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("domain check CLI: runs through a symlinked path, and a fixture it cannot read exits 2", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-rsi-b-domain-cli-"));
  try {
    const fixture = join(dir, "live-run.json");
    const reply = JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "write billing@brightdesk.com" } }] });
    writeFileSync(fixture, JSON.stringify({ exchanges: [{ response: { status: 200, contentType: "application/json", body: reply } }] }));
    const link = join(dir, "fixture-domains.ts");
    symlinkSync(DOMAIN_CHECK, link);
    const viaLink = spawnSync(process.execPath, ["--import", "tsx", link, fixture], { encoding: "utf8" });
    assert.equal(viaLink.status, 1, viaLink.stdout + viaLink.stderr);
    assert.equal(viaLink.stdout, "FIXTURE-DOMAIN-REFUSED brightdesk.com\n");
    writeFileSync(fixture, "{");
    const broken = spawnSync(process.execPath, ["--import", "tsx", DOMAIN_CHECK, fixture], { encoding: "utf8" });
    assert.equal(broken.status, 2);
    assert.doesNotMatch(broken.stdout, /FIXTURE-DOMAINS-OK/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("domain check: reserved names are allowed, any other domain is refused", () => {
  for (const domain of ["brightdesk.example", "status.brightdesk.example", "a.b.brightdesk.example", "shop.test", "x.invalid", "localhost", "BRIGHTDESK.EXAMPLE"]) {
    assert.equal(domainAllowed(domain), true, domain);
  }
  for (const domain of ["brightdesk.com", "status.brightdesk.com", "brightdesk.example.com", "example.com", "brightdeskexample", "notexample", "foo.localhost", "localhost.com", "brightdesk.testing"]) {
    assert.equal(domainAllowed(domain), false, domain);
  }
});

test("domain check: finds hostnames, URLs, emails and subdomains in reply text", () => {
  // Allowed: the reserved example domain, its subdomains and emails on it, localhost.
  assert.deepEqual(
    refusedDomains("Reset at https://brightdesk.example/reset, see status.brightdesk.example, write to security@brightdesk.example or http://localhost:8080."),
    []
  );
  assert.deepEqual(domainsIn("Write to privacy@brightdesk.example."), ["brightdesk.example"]);
  assert.deepEqual(domainsIn("Write to first.last@brightdesk.example."), ["brightdesk.example"]);
  // Refused: the domain only, lower case, once each, in order. An email gives its domain, a URL its host.
  assert.deepEqual(refusedDomains("Email billing@brightdesk.com or Privacy@BrightDesk.com."), ["brightdesk.com"]);
  assert.deepEqual(refusedDomains("Check https://status.brightdesk.com/incidents and www.brightdesk.io"), ["status.brightdesk.com", "www.brightdesk.io"]);
  assert.deepEqual(refusedDomains("Use brightdesk.example.com, not brightdesk.example."), ["brightdesk.example.com"]);
  assert.deepEqual(refusedDomains("Go to [the status page](https://status.brightdesk.com)."), ["status.brightdesk.com"]);
  // Not domains: paths, file names, abbreviations, version numbers, an address.
  assert.deepEqual(domainsIn("Settings > Billing. Download invoice.pdf or export.csv, e.g. in v2.5 at 127.0.0.1 (i.e. now). Files: selected.agent.json."), []);
  assert.deepEqual(domainsIn("Download export.csv: it has all messages. Import messages.ics or contacts.vcf."), []);
  // A file name in host position still counts; so does a name whose last label is a real TLD (.zip, .md).
  assert.deepEqual(refusedDomains("Open https://report.pdf/x or report.pdf:8080"), ["report.pdf"]);
  assert.deepEqual(refusedDomains("Visit help.brightdesk.zip or brightdesk.md now"), ["help.brightdesk.zip", "brightdesk.md"]);
  // Markdown emphasis and other punctuation around a name do not hide it.
  assert.deepEqual(refusedDomains("Email _privacy@brightdesk.com_ or see __https://status.brightdesk.net__, -brightdesk.org, (brightdesk.io)."),
    ["brightdesk.com", "status.brightdesk.net", "brightdesk.org", "brightdesk.io"]);
  assert.deepEqual(refusedDomains("Email _privacy@brightdesk.example_ or **status.brightdesk.example**."), []);
  // A host of one label in a URL or an email address counts; a handle does not.
  assert.deepEqual(refusedDomains("Reset at https://brightdesk/reset or write to billing@brightdesk; ping @brightdesk."), ["brightdesk"]);
  assert.deepEqual(refusedDomains("Try http://localhost:8080/ or ops@localhost."), []);
  // Internationalized names are read whole, also with another script's full stop.
  assert.deepEqual(refusedDomains("Try bücher.de, status.brightdesk.example.рф and пример。рф"), ["bücher.de", "status.brightdesk.example.рф", "пример.рф"]);
});

test("domain check: reads the model's text from both wire formats, joined across stream chunks", () => {
  const chunk = (body: object) => `data: ${JSON.stringify(body)}\n\n`;
  const chat =
    chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "Write to billing@bright", reasoning: "[omitted]" } }] }) +
    chunk({ choices: [{ index: 0, delta: { content: "desk.com today." }, finish_reason: null }] }) +
    chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "remember", arguments: '{"content":"see priv' } }] } }] }) +
    chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'acy.brightdesk.net"}' } }] }, finish_reason: "tool_calls" }] }) +
    "data: [DONE]\n\n";
  assert.deepEqual(replyText("text/event-stream", chat), ["Write to billing@brightdesk.com today.", "see privacy.brightdesk.net"]);
  assert.deepEqual(
    fixtureRefusedDomains({ exchanges: [{ response: { contentType: "text/event-stream", body: chat } }] }),
    ["brightdesk.com", "privacy.brightdesk.net"]
  );
  const whole = JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "Try status.brightdesk.example", refusal: null } }] });
  assert.deepEqual(replyText("application/json", whole), ["Try status.brightdesk.example"]);

  const event = (type: string, body: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`;
  const anthropic =
    event("message_start", { message: { type: "message", role: "assistant", model: "m", content: [], usage: { input_tokens: 1, output_tokens: 1 } } }) +
    event("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "" } }) +
    event("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: "[omitted]" } }) +
    event("content_block_start", { index: 1, content_block: { type: "text", text: "" } }) +
    event("content_block_delta", { index: 1, delta: { type: "text_delta", text: "See status.bright" } }) +
    event("content_block_delta", { index: 1, delta: { type: "text_delta", text: "desk.com" } }) +
    event("content_block_start", { index: 2, content_block: { type: "tool_use", id: "t", name: "remember", input: {} } }) +
    event("content_block_delta", { index: 2, delta: { type: "input_json_delta", partial_json: '{"content":"ops@' } }) +
    event("content_block_delta", { index: 2, delta: { type: "input_json_delta", partial_json: 'brightdesk.test"}' } }) +
    event("message_stop", {});
  // The tool_use block's own strings (type, id, name) are read too, then its streamed input.
  assert.deepEqual(replyText("text/event-stream", anthropic), ["See status.brightdesk.com", "ops@brightdesk.test", "tool_use", "t", "remember"]);
  assert.deepEqual(
    fixtureRefusedDomains({ exchanges: [{ response: { contentType: "text/event-stream", body: anthropic } }] }),
    ["status.brightdesk.com"]
  );
  // Content parts, object arguments, the older function_call, and other Anthropic blocks are read too.
  const parts = JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: [{ type: "text", text: "Email billing@brightdesk.com" }],
    tool_calls: [{ index: 0, function: { name: "remember", arguments: { content: "see help.brightdesk.net" } } }],
    function_call: { name: "remember", arguments: '{"content":"ops@brightdesk.org"}' } } }] });
  assert.deepEqual(fixtureRefusedDomains({ exchanges: [{ response: { contentType: "application/json", body: parts } }] }).sort(),
    ["brightdesk.com", "brightdesk.org", "help.brightdesk.net"]);
  const server = JSON.stringify({ type: "message", role: "assistant", content: [
    { type: "thinking", thinking: "[omitted]" },
    { type: "server_tool_use", id: "s", name: "web_search", input: { query: "status.brightdesk.com" } },
    { type: "text", text: "See status.brightdesk.example" }
  ] });
  assert.deepEqual(fixtureRefusedDomains({ exchanges: [{ response: { contentType: "application/json", body: server } }] }), ["status.brightdesk.com"]);
  // A body in neither format is read whole.
  assert.deepEqual(fixtureRefusedDomains({ exchanges: [{ response: { contentType: "text/plain", body: "ask help.brightdesk.org" } }] }), ["help.brightdesk.org"]);
});

/** A chat-completions request in which omega's remember tool returned `memoryId`. */
const afterRemember = (memoryId: string, question = "This is the third time this broke.") => ({
  model: "m",
  messages: [
    { role: "system", content: "Be brief." },
    { role: "user", content: question },
    { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "remember", arguments: '{"content":"repeat break"}' } }] },
    { role: "tool", tool_call_id: "call_1", content: JSON.stringify({ id: memoryId, content: "repeat break", scope: "agent", tags: ["cli"] }) }
  ],
  tools: [{ type: "function", function: { name: "remember" } }],
  stream: true
});
const LIVE_ID = "mem_64b2b7a5-afba-4707-99ff-5b22fe9044e3";
const REPLAY_ID = "mem_65b8293f-fdc5-4ebf-8baf-ace335c91dc8";

test("requestDigest: the memory id a tool result holds does not count, everything that decides the reply does", () => {
  const digest = requestDigest(afterRemember(LIVE_ID));
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(requestDigest(afterRemember(REPLAY_ID)), digest);
  assert.notEqual(requestDigest(afterRemember(LIVE_ID, "Another question.")), digest);
  const toolSaid = afterRemember(LIVE_ID);
  toolSaid.messages[3]!.content = JSON.stringify({ id: LIVE_ID, content: "something else", scope: "agent", tags: ["cli"] });
  assert.notEqual(requestDigest(toolSaid), digest);
  // A memory id the model wrote itself is part of its turn and counts.
  const modelSaid = afterRemember(LIVE_ID);
  modelSaid.messages[2]!.content = `Saved as ${LIVE_ID}.`;
  const modelSaidOther = afterRemember(REPLAY_ID);
  modelSaidOther.messages[2]!.content = `Saved as ${REPLAY_ID}.`;
  assert.notEqual(requestDigest(modelSaid), requestDigest(modelSaidOther));
  // Two memories stay two: they are numbered, not merged.
  const two = (a: string, b: string) => ({ model: "m", messages: [
    { role: "tool", tool_call_id: "c1", content: JSON.stringify({ id: a }) },
    { role: "tool", tool_call_id: "c2", content: JSON.stringify({ id: b }) }
  ] });
  assert.equal(requestDigest(two(LIVE_ID, REPLAY_ID)), requestDigest(two(REPLAY_ID, LIVE_ID)));
  assert.notEqual(requestDigest(two(LIVE_ID, LIVE_ID)), requestDigest(two(LIVE_ID, REPLAY_ID)));
  // Anthropic Messages: the result is a tool_result block in a user turn.
  const anthropic = (id: string) => ({ model: "m", system: "Be brief.", messages: [
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: JSON.stringify({ id }) }] }] }
  ] });
  assert.equal(requestDigest(anthropic(LIVE_ID)), requestDigest(anthropic(REPLAY_ID)));
});

test("ReplayQueues: copies of a request get its replies in order, other requests in any order, never another's reply", () => {
  const exchange = (body: unknown, reply: string): Exchange => ({
    step: "run 1",
    requestDigest: requestDigest(body),
    request: { method: "POST", path: "/chat/completions", body },
    response: { status: 200, contentType: "application/json", body: reply }
  });
  const ask = { model: "m", messages: [{ role: "user", content: "How do I cancel?" }] };
  const other = { model: "m", messages: [{ role: "user", content: "Is it down?" }] };
  // Recorded live: two identical requests, a remember follow-up, then another request.
  const queues = new ReplayQueues([
    exchange(ask, "first"),
    exchange(ask, "second"),
    exchange(afterRemember(LIVE_ID), "after remember"),
    exchange(other, "other")
  ]);
  const reply = (body: unknown) => {
    const next = queues.take(requestDigest(body));
    return "missing" in next ? next.missing : next.response.body;
  };
  // Replayed: the other request first, the follow-up with a fresh memory id, then the copies.
  assert.equal(reply(other), "other");
  assert.equal(reply(afterRemember(REPLAY_ID)), "after remember");
  assert.equal(reply(ask), "first");
  assert.deepEqual(queues.unused(), [{ digest: requestDigest(ask), count: 1 }]);
  assert.equal(reply(ask), "second");
  assert.match(reply(ask), /^call 5 is copy 3 of request sha256:[0-9a-f]{12}, but the recording holds 2$/);
  assert.match(reply({ model: "m", messages: [] }), /^call 6 sends request sha256:[0-9a-f]{12}, which the recording does not hold$/);
  assert.deepEqual(queues.unused(), []);
});

test("readFixture gives an older fixture's exchanges (bare-hex key) a requestDigest from the request body", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-rsi-b-legacy-"));
  try {
    const body = afterRemember(LIVE_ID);
    const legacy = {
      description: "older format", provider: "chat-completions", model: "m", providerId: "openai-compatible:m", recordedAt: "2026-11-01T00:00:00.000Z",
      exchanges: [{ step: "run 1", key: "0".repeat(16), request: { method: "POST", path: "/chat/completions", body }, response: { status: 200, contentType: "application/json", body: "{}" } }]
    };
    writeFileSync(join(dir, "legacy.json"), JSON.stringify(legacy));
    const [read] = readFixture(join(dir, "legacy.json")).exchanges;
    assert.equal(read!.requestDigest, requestDigest(body));
    assert.equal("key" in read!, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
