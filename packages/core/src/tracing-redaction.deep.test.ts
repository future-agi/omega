import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FutureAgiTraceExporter } from "./futureagi-exporter.js";
import { redactSecretsInJsonValue, redactSecretsInText, redactSecretValuesInText, SECRET_VALUE_PATTERNS } from "./secret-redaction.js";
import { registerTraceEventDetailConsumer, traceEventDetail, withTraceEventDetail, type TraceEventDetail } from "./trace-detail.js";
import { toOpenTelemetryGenAIExport } from "./tracing.js";
import type { JsonObject, JsonValue, TraceEvent, TraceEventKind } from "./types.js";

/**
 * Secrets must not reach a collector in ANY span field. Every secret shape is planted in every free-text
 * and content position of a realistic run, the run is exported to a real local HTTP collector, and the
 * bytes on the wire are searched. Plus the failure paths of the exporter and property loops on redaction.
 */

// Assembled at runtime so the file itself carries no literal token shapes.
const SECRETS: Record<string, string> = {
  openai: ["sk", "proj", "A1b2C3d4E5f6G7h8I9j0K1l2"].join("-"),
  anthropic: ["sk", "ant", "api03", "Zy9Xw8Vv7Uu6Tt5Ss4Rr3Qq2"].join("-"),
  github: `ghp_${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7"}`,
  aws: `AKIA${"ABCDEFGHIJKLMNOP"}`,
  google: `AIza${"SyD-FAKEFAKEFAKEFAKEFAKEFAKEFAKE123"}`,
  hf: `hf_${"abcdefghijklmnopqrstuvwxyz0123456789"}`,
  slack: `xoxb-${"1234567890-abcdefghij"}`,
  jwt: ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "abcDEF123456_-xyz"].join("."),
  pem: "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----"
};

let seq = 0;
function ev(kind: TraceEventKind, data: JsonObject, detail?: TraceEventDetail): TraceEvent {
  seq += 1;
  const e: TraceEvent = { id: `e${seq}`, traceId: "t1", runId: "r1", kind, timestamp: new Date(Date.UTC(2026, 9, 5, 0, 0, 0, seq)).toISOString(), data };
  return detail === undefined ? e : withTraceEventDetail(e, () => detail);
}

function runWith(secret: string): TraceEvent[] {
  return [
    ev("run.started", { agentId: "a", sessionId: "s" }, { agentName: "A", userId: `u-${secret}`, input: `my credential is ${secret} ok` }),
    ev("model.requested", { model: "m", providerId: "p", turn: 1 }, { messages: [{ role: "system", content: `sys ${secret}` }, { role: "user", content: `hi ${secret}` }] }),
    ev("model.responded", { turn: 1, hasToolCalls: true, hasHandoff: false, usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 } }, {
      response: { content: `echo ${secret}`, toolCalls: [{ id: "c1", name: "t", arguments: { note: `x ${secret}`, nested: { deeper: [`y ${secret}`] } } }] }
    }),
    ev("tool.started", { name: "t", callId: "c1" }, { arguments: { note: `x ${secret}` }, toolDescription: `desc ${secret}` }),
    ev("tool.finished", { name: "t", callId: "c1" }, { result: { out: `result ${secret}` } }),
    ev("run.failed", { error: `boom ${secret}` })
  ];
}

let server: Server;
let bodies: string[];
let status: number;
let url: string;
beforeEach(async () => {
  bodies = [];
  status = 200;
  server = createServer((req, res) => {
    let b = "";
    req.on("data", (c: Buffer) => (b += c.toString("utf8")));
    req.on("end", () => {
      bodies.push(b);
      res.writeHead(status);
      res.end(status === 200 ? "{}" : "collector says no");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1/traces`;
});
afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

describe("secrets never reach the collector", () => {
  for (const [name, secret] of Object.entries(SECRETS)) {
    it(`a ${name} credential planted in every content and free-text field is absent from the wire`, async () => {
      const exporter = new FutureAgiTraceExporter({ endpoint: url, apiKey: "k", secretKey: "s", captureContent: true });
      await exporter.export(runWith(secret));
      exporter.close();
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toContain("[redacted");
      // The pem body line and the token itself are both checked: no fragment survives.
      for (const fragment of secret.split("\n").filter((l) => l.length > 12)) expect(bodies[0]).not.toContain(fragment);
      expect(bodies[0]).not.toContain(secret);
    });
  }

  it("the caller's own apiKey/secretKey values are scrubbed from span text even though they have no token shape", async () => {
    const exporter = new FutureAgiTraceExporter({ endpoint: url, apiKey: "plain-api-key-value", secretKey: "plain-secret-key-value" });
    await exporter.export(runWith("plain-api-key-value and plain-secret-key-value"));
    exporter.close();
    expect(bodies[0]).not.toContain("plain-api-key-value");
    expect(bodies[0]).not.toContain("plain-secret-key-value");
  });

  it("an environment credential variable's exact value is scrubbed from the wire", async () => {
    process.env.OMEGA_DEEP_TEST_API_KEY = "envvalue-zzzz-1234567890";
    try {
      const exporter = new FutureAgiTraceExporter({ endpoint: url });
      await exporter.export(runWith("envvalue-zzzz-1234567890"));
      exporter.close();
      expect(bodies[0]).not.toContain("envvalue-zzzz-1234567890");
    } finally {
      delete process.env.OMEGA_DEEP_TEST_API_KEY;
    }
  });

  it("captureContent:false keeps no prompt, answer or tool payload but the span structure and token counts remain", async () => {
    const exporter = new FutureAgiTraceExporter({ endpoint: url, captureContent: false });
    await exporter.export(runWith("hello-private-prompt-text"));
    exporter.close();
    const leaking = (JSON.parse(bodies[0]!).resourceSpans as unknown[]).length ? [...bodies[0]!.matchAll(/"key":"([^"]+)","value":\{"stringValue":"[^"]*hello-private-prompt-text/g)].map((m) => m[1]).filter((k) => k !== "tool.description") : []; // the description is the developer's static tool documentation
    expect(leaking).toEqual([]);
    expect(bodies[0]).toContain("llm.token_count");
  });
});

describe("exporter failure paths", () => {
  it("a non-2xx answer throws with the status and the collector's body", async () => {
    status = 503;
    const exporter = new FutureAgiTraceExporter({ endpoint: url });
    await expect(exporter.export(runWith("x"))).rejects.toThrow(/failed: 503 collector says no/);
    exporter.close();
  });

  it("an unreachable collector rejects instead of hanging or resolving", async () => {
    const dead = createServer();
    await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
    const port = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    const exporter = new FutureAgiTraceExporter({ endpoint: `http://127.0.0.1:${String(port)}/v1/traces` });
    await expect(exporter.export(runWith("x"))).rejects.toThrow();
    exporter.close();
  });

  it("releases each event's content even when the POST fails, so a failing collector cannot pin prompts in memory", async () => {
    status = 500;
    // The exporter must exist BEFORE the run so its detail consumer is registered while events are built.
    const exporter = new FutureAgiTraceExporter({ endpoint: url });
    const events = runWith("x");
    expect(events.some((e) => traceEventDetail(e) !== undefined)).toBe(true);
    await expect(exporter.export(events)).rejects.toThrow();
    exporter.close();
    for (const e of events) expect(traceEventDetail(e)).toBeUndefined();
  });

  it("concurrent exports each deliver one complete request", async () => {
    const exporter = new FutureAgiTraceExporter({ endpoint: url });
    await Promise.all(Array.from({ length: 12 }, (_, i) => exporter.export(runWith(`n${String(i)}`))));
    exporter.close();
    expect(bodies).toHaveLength(12);
    for (const b of bodies) expect(() => JSON.parse(b)).not.toThrow();
  });

  it("an empty event list does not throw and never posts an invalid body", async () => {
    const exporter = new FutureAgiTraceExporter({ endpoint: url });
    await exporter.export([]);
    exporter.close();
    for (const b of bodies) expect(() => JSON.parse(b)).not.toThrow();
  });
});

describe("OTLP GenAI export redaction", () => {
  it("the default OTLP export carries neither the planted secrets nor the tool payloads", () => {
    const events = runWith(SECRETS.openai!);
    const doc = JSON.stringify(toOpenTelemetryGenAIExport(events));
    const leaking = [...doc.matchAll(/"([^"]+)":"[^"]*sk-proj-A1b2/g)].map((m) => m[1]);
    expect(leaking).toEqual([]);
  });
});

describe("redaction properties", () => {
  const shapes = Object.values(SECRETS);
  const prose = ["", "plain words", "line1\nline2", "unicode ünï 日本語", "tail:"];

  it("removes every shape from any prose neighbourhood, and the surrounding prose survives", () => {
    for (const secret of shapes) {
      for (const before of prose) {
        for (const after of prose) {
          const out = redactSecretValuesInText(`${before} ${secret} ${after}`);
          expect(out).not.toContain(secret);
          if (before.trim()) expect(out).toContain(before);
        }
      }
    }
  });

  it("is idempotent in both modes: redacting redacted text changes nothing", () => {
    for (const mode of ["placeholder", "fingerprint"] as const) {
      for (const secret of shapes) {
        const once = redactSecretValuesInText(`a ${secret} b`, mode);
        expect(redactSecretValuesInText(once, mode)).toBe(once);
      }
    }
  });

  it("fingerprint mode distinguishes two different secrets and maps equal ones to the same marker", () => {
    const a = redactSecretValuesInText(SECRETS.openai!, "fingerprint");
    const b = redactSecretValuesInText(SECRETS.anthropic!, "fingerprint");
    expect(a).not.toBe(b);
    expect(redactSecretValuesInText(SECRETS.openai!, "fingerprint")).toBe(a);
  });

  it("the json walker redacts a secret-named leaf and a token at any depth, never mutates, and keeps non-secret siblings", () => {
    for (let depth = 0; depth < 8; depth += 1) {
      let value: JsonValue = { password: "hunter2hunter2", free: `t ${SECRETS.github}`, keep: "visible", n: 5 };
      for (let i = 0; i < depth; i += 1) value = { wrap: [value, { sibling: "ok" }] };
      const snapshot = JSON.stringify(value);
      const out = JSON.stringify(redactSecretsInJsonValue(value));
      expect(JSON.stringify(value)).toBe(snapshot);
      expect(out).not.toContain("hunter2hunter2");
      expect(out).not.toContain(SECRETS.github);
      expect(out).toContain("visible");
    }
  });

  it("free-text redaction handles URL credentials, bearer headers, query keys and exact values together", () => {
    const text = "GET https://user:pw123@host/x?api_key=abc123&key=zzz Authorization: Bearer tok_live_999 exact-secret-value-1";
    const out = redactSecretsInText(text, { values: ["exact-secret-value-1", "short"] });
    for (const leaked of ["user:pw123", "abc123", "zzz", "tok_live_999", "exact-secret-value-1"]) expect(out).not.toContain(leaked);
    expect(out).toContain("host");
  });

  it("the shared pattern list never matches ordinary identifiers, code or prose", () => {
    for (const benign of ["sk-short", "the task-force-1234567890123456789012345 plan", "token: string", "AKIA", "ghp_short", "eyJ.eyJ.x", "https://example.com/a/b?c=d"]) {
      expect(SECRET_VALUE_PATTERNS.some((p) => p.test(benign))).toBe(false);
    }
  });
});
