import { describe, expect, it } from "vitest";
import { STUDIO_CALL_TRY_TEXT_LIMIT, type StudioCallTryResult, type StudioModelCall } from "@omega/studio-protocol/client";
import { tryOrigin } from "./try-request.js";
import {
  buildPlaygroundTryRequest,
  buildPromptSnapshotJson,
  compareTryOutputs,
  diffPromptLines,
  diffPromptVariants,
  extractPromptVariables,
  extractTemplateVariables,
  findMissingVariables,
  interpolateTemplate,
  parsePromptSnapshotJson,
  PROMPT_SNAPSHOT_SCHEMA,
  validatePlaygroundOverrides,
  type PromptVariant
} from "./prompt-playground.js";

const CALL: StudioModelCall = {
  callId: "call_1",
  model: "openrouter:google/gemini-3.5-flash",
  turn: 1,
  startedAt: "2026-10-22T10:00:01.000Z",
  durationMs: 900,
  usage: { inputTokens: 120, outputTokens: 40, totalTokens: 160 },
  costUsd: 0.0005,
  toolCalls: [],
  content: {
    promptSource: "transcript",
    response: "Original reply",
    prompt: [
      { role: "system", content: "You assist {{customer}} with order {{order_id}}." },
      { role: "user", content: "Status for {{order_id}}?" }
    ]
  }
};

const ORIGIN = tryOrigin(CALL, {
  temperature: null,
  tools: ["lookup_order"],
  allowedTools: ["lookup_order", "issue_refund"]
});

describe("template variable extraction and interpolation", () => {
  it("extracts unique variables in order of first appearance and ignores forbidden prototype keys", () => {
    const text = "Hi {{ customer }}, check {{order.id}} for {{customer}} ({{ tier-name }}), ignore {{__proto__}} {{constructor}} {{prototype}}.";
    expect(extractTemplateVariables(text)).toEqual(["customer", "order.id", "tier-name"]);
    expect(extractPromptVariables(["{{a}} {{b}}", "{{b}} {{c}}"])).toEqual(["a", "b", "c"]);
  });

  it("interpolates own values cleanly, preserves missing placeholders by default, and handles literal $ sequences", () => {
    expect(interpolateTemplate("Hello {{name}}, price is {{price}} ({{missing}})", { name: "Ada", price: "$100 $& $$" }))
      .toBe("Hello Ada, price is $100 $& $$ ({{missing}})");
    expect(interpolateTemplate("Hello {{name}} {{missing}}", { name: "Ada" }, { missingStrategy: "empty" }))
      .toBe("Hello Ada ");
    expect(interpolateTemplate("Hi {{name}}!", { name: "" })).toBe("Hi !");
    expect(interpolateTemplate("Hi {{name}}!", { name: "" }, { keepEmpty: true })).toBe("Hi {{name}}!");
    expect(findMissingVariables(["Hi {{name}} {{missing}}"], { name: "Ada", missing: "" })).toEqual(["missing"]);
  });

  it("never reads values from prototypes or Object.prototype", () => {
    const inherited = Object.assign(Object.create({ leaked: "from-proto" }), { own: "ok" }) as Record<string, string>;
    expect(interpolateTemplate("{{own}} {{leaked}} {{toString}} {{constructor}} {{__proto__}}", inherited))
      .toBe("ok {{leaked}} {{toString}} {{constructor}} {{__proto__}}");
    expect(findMissingVariables(["{{own}} {{leaked}} {{toString}}"], inherited)).toEqual(["leaked", "toString"]);
  });
});

describe("override validation and StudioCallTryRequest construction", () => {
  it("validates model, temperature, and maxTokens bounds", () => {
    expect(validatePlaygroundOverrides({ model: "vertex:gemini-3.5-flash", temperature: "0.7", maxTokens: "512" }, null))
      .toEqual({ validated: { model: "vertex:gemini-3.5-flash", temperature: 0.7, maxTokens: 512 } });
    expect(validatePlaygroundOverrides({ model: "vertex:gemini-3.5-flash", temperature: "", maxTokens: "" }, 0.4))
      .toEqual({ validated: { model: "vertex:gemini-3.5-flash", temperature: null, maxTokens: undefined } });
    expect("problem" in validatePlaygroundOverrides({ model: "bad model", temperature: "", maxTokens: "" }, null)).toBe(true);
    expect("problem" in validatePlaygroundOverrides({ model: "m", temperature: "2.5", maxTokens: "" }, null)).toBe(true);
    expect("problem" in validatePlaygroundOverrides({ model: "m", temperature: "-0.1", maxTokens: "" }, null)).toBe(true);
    expect("problem" in validatePlaygroundOverrides({ model: "m", temperature: "", maxTokens: "0" }, null)).toBe(true);
    expect("problem" in validatePlaygroundOverrides({ model: "m", temperature: "", maxTokens: "12.5" }, null)).toBe(true);
    expect("problem" in validatePlaygroundOverrides({ model: "m", temperature: "", maxTokens: "1000001" }, null)).toBe(true);
  });

  it("builds a protocol-compliant StudioCallTryRequest without sending unsupported maxTokens on the wire", () => {
    const prompt: PromptVariant = {
      label: "Prompt A",
      system: "You assist {{customer}} with order {{order_id}}.",
      user: "Status for {{order_id}}?"
    };
    const built = buildPlaygroundTryRequest({
      origin: ORIGIN,
      prompt,
      variables: { customer: "Ada", order_id: "A-1001" },
      overrides: { model: "openrouter:google/gemini-3.5-pro", temperature: "0.3", maxTokens: "256" }
    });
    expect("request" in built).toBe(true);
    if (!("request" in built)) return;
    expect(built.maxTokens).toBe(256);
    expect(Object.keys(built.request).sort()).toEqual(["messages", "model", "temperature"]);
    expect("maxTokens" in (built.request as Record<string, unknown>)).toBe(false);
    expect(built.request.model).toBe("openrouter:google/gemini-3.5-pro");
    expect(built.request.temperature).toBe(0.3);
    expect(built.request.messages).toEqual([
      { role: "system", content: "You assist Ada with order A-1001." },
      { role: "user", content: "Status for A-1001?" }
    ]);
  });

  it("rejects modified messages when a recorded message was truncated or exceeds text limit", () => {
    const cutOrigin = tryOrigin({
      ...CALL,
      content: {
        promptSource: "transcript",
        response: "Reply",
        prompt: [
          { role: "system", content: "Cut system", truncated: true },
          { role: "user", content: "Question" }
        ]
      }
    }, undefined);
    const cutResult = buildPlaygroundTryRequest({
      origin: cutOrigin,
      prompt: { label: "A", system: "Edited system", user: "Question" },
      variables: {},
      overrides: { model: CALL.model, temperature: "", maxTokens: "" }
    });
    expect("problem" in cutResult && cutResult.problem).toContain("cut");

    const huge = buildPlaygroundTryRequest({
      origin: ORIGIN,
      prompt: { label: "A", system: "x".repeat(STUDIO_CALL_TRY_TEXT_LIMIT + 1), user: "Hi" },
      variables: {},
      overrides: { model: CALL.model, temperature: "", maxTokens: "" }
    });
    expect("problem" in huge && huge.problem).toContain("exceeds");
  });
});

describe("deterministic line-by-line prompt diff and output comparison", () => {
  it("reports identical prompts as equal with zero added/removed lines", () => {
    const diff = diffPromptLines("Line 1\nLine 2", "Line 1\r\nLine 2");
    expect(diff.equal).toBe(true);
    expect(diff.added).toBe(0);
    expect(diff.removed).toBe(0);
    expect(diff.unchanged).toBe(2);
    expect(diffPromptLines("", "")).toEqual({ lines: [], added: 0, removed: 0, unchanged: 0, equal: true });
  });

  it("computes minimal deterministic added, removed, and unchanged lines with line numbers", () => {
    const a = "Header\nBe polite.\nKeep it short.";
    const b = "Header\nBe concise and direct.\nKeep it short.\nCite order ID.";
    const first = diffPromptLines(a, b);
    const second = diffPromptLines(a, b);
    expect(first).toEqual(second);
    expect(first.equal).toBe(false);
    expect(first.unchanged).toBe(2);
    expect(first.removed).toBe(1);
    expect(first.added).toBe(2);
    expect(first.lines).toEqual([
      { kind: "unchanged", text: "Header", lineA: 1, lineB: 1 },
      { kind: "removed", text: "Be polite.", lineA: 2, lineB: null },
      { kind: "added", text: "Be concise and direct.", lineA: null, lineB: 2 },
      { kind: "unchanged", text: "Keep it short.", lineA: 3, lineB: 3 },
      { kind: "added", text: "Cite order ID.", lineA: null, lineB: 4 }
    ]);

    const vDiff = diffPromptVariants(
      { label: "A", system: a, user: "Same user" },
      { label: "B", system: b, user: "Same user" }
    );
    expect(vDiff.hasChanges).toBe(true);
    expect(vDiff.system.equal).toBe(false);
    expect(vDiff.user.equal).toBe(true);
  });

  it("compares side-by-side try results for latency, tokens, cost, and reply diff", () => {
    const base: StudioCallTryResult = {
      runId: "run_1",
      callId: "call_1",
      nodeId: "answer",
      model: CALL.model,
      temperature: 0.2,
      tools: [],
      messages: 2,
      changed: ["messages"],
      startedAt: "2026-10-22T10:00:01.000Z",
      durationMs: 1200,
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      costUsd: 0.002,
      reply: "Line A\nShared",
      plannedToolCalls: []
    };
    const next: StudioCallTryResult = {
      ...base,
      durationMs: 800,
      usage: { inputTokens: 100, outputTokens: 30, totalTokens: 130 },
      costUsd: 0.0015,
      reply: "Line B\nShared"
    };
    const comparison = compareTryOutputs(base, next);
    expect(comparison.latencyDeltaMs).toBe(-400);
    expect(comparison.latencySummary).toBe("-0.4 s vs A");
    expect(comparison.tokenDelta).toBe(-20);
    expect(comparison.tokenSummary).toBe("-20 tokens vs A");
    expect(comparison.costDeltaUsd).toBe(-0.0005);
    expect(comparison.costSummary).toBe("-$0.0005 vs A");
    expect(comparison.replyDiff.added).toBe(1);
    expect(comparison.replyDiff.removed).toBe(1);
  });
});

describe("prompt snapshot JSON export and import", () => {
  it("round-trips A/B prompts, sorted variables, and overrides cleanly", () => {
    const json = buildPromptSnapshotJson({
      exportedAt: "2026-10-22T12:00:00.000Z",
      source: { runId: "run_1", callId: "call_1", nodeId: "answer" },
      mode: "ab",
      overrides: { model: "vertex:gemini-3.5-flash", temperature: "0.4", maxTokens: "400" },
      variables: { zeta: "last", alpha: "first" },
      variantA: { label: "Prompt A", system: "Sys A {{alpha}}", user: "User A {{zeta}}" },
      variantB: { label: "Prompt B", system: "Sys B {{alpha}}", user: "User B {{zeta}}" }
    });
    const parsedObj = JSON.parse(json) as { schema: string; variables: Record<string, string> };
    expect(parsedObj.schema).toBe(PROMPT_SNAPSHOT_SCHEMA);
    expect(Object.keys(parsedObj.variables)).toEqual(["alpha", "zeta"]);

    const loaded = parsePromptSnapshotJson(json);
    expect("snapshot" in loaded).toBe(true);
    if (!("snapshot" in loaded)) return;
    expect(loaded.snapshot.mode).toBe("ab");
    expect(loaded.snapshot.overrides).toEqual({ model: "vertex:gemini-3.5-flash", temperature: "0.4", maxTokens: "400" });
    expect(loaded.snapshot.variables.alpha).toBe("first");
    expect(loaded.snapshot.variantB.system).toBe("Sys B {{alpha}}");
  });

  it("rejects malformed snapshots and strips prototype-polluting keys", () => {
    expect("problem" in parsePromptSnapshotJson("")).toBe(true);
    expect("problem" in parsePromptSnapshotJson("{not json")).toBe(true);
    expect("problem" in parsePromptSnapshotJson(JSON.stringify({ schema: "wrong/1" }))).toBe(true);

    const pollutedRaw = '{"schema":"omega.prompt-playground/v1","mode":"single","overrides":{"model":"m","temperature":"0.2","maxTokens":"100"},"variables":{"__proto__":{"polluted":true},"ok":"yes"},"variantA":{"label":"A","system":"S","user":"U"},"variantB":{"label":"B","system":"S","user":"U"}}';
    const loaded = parsePromptSnapshotJson(pollutedRaw);
    expect("snapshot" in loaded).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    if ("snapshot" in loaded) {
      expect(loaded.snapshot.variables.ok).toBe("yes");
      expect(Object.hasOwn(loaded.snapshot.variables, "__proto__")).toBe(false);
    }
  });
});
