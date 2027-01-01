import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject, TraceEvent } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAtifTrajectoryRecorder,
  resolveAtifPath,
  resolveLaunchReasoningEffort,
  resolvePositiveIntLaunchOption,
} from "./atif-trajectory.js";
import { claimTrajectoryOut, requestTrajectoryOut } from "./trajectory-out.js";

/** What the runtime keeps beside an event: a tool's arguments and result. Core does not export the writer. */
const details = vi.hoisted(() => new WeakMap<object, unknown>());
vi.mock("@omega/core", async (original) => ({
  ...(await original<typeof import("@omega/core")>()),
  traceEventDetail: (event: object) => details.get(event),
}));

/** Runs `body` while `Object.prototype` answers for `planted`. */
function polluted<T>(planted: Record<string, unknown>, body: () => T): T {
  try {
    for (const [name, value] of Object.entries(planted)) {
      Object.defineProperty(Object.prototype, name, { value, configurable: true });
    }
    return body();
  } finally {
    for (const name of Object.keys(planted)) Reflect.deleteProperty(Object.prototype, name);
  }
}

describe("trajectory recorder: secrets and inherited fields", () => {
  let folder: string;
  let atif: string;
  let out: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "omega-atif-screening-"));
    atif = join(folder, "v18.json");
    out = join(folder, "v17.json");
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  const start = () => {
    requestTrajectoryOut({ OMEGA_TRAJECTORY_OUT: out });
    return createAtifTrajectoryRecorder({
      outputPath: atif,
      sessionId: "session-1",
      agentVersion: "0.0.1",
      modelName: "model-a",
    });
  };
  const event = (kind: TraceEvent["kind"], data: JsonObject): TraceEvent => ({
    id: `event-${kind}`,
    traceId: "trace-1",
    runId: "run-1",
    timestamp: "2026-01-01T00:00:00.000Z",
    kind,
    data,
  });

  // Letters only: no other rule sees a secret in it.
  const key = "ABCDEFGHIJKLMNOPQRSTUV";

  it.each([
    `x-api-key: ${key}`,
    `X-API-KEY:${key}`,
    `X-Api-Key :\t${key}`,
    `curl -H "x-api-key: ${key}" https://example.test`,
    `curl -H 'x-api-key: ${key}' https://example.test`,
    `{"x-api-key":"${key}"}`,
    `{'x-api-key': '${key}'}`,
    `{\\"x-api-key\\": \\"${key}\\"}`,
    `"x-api-key": ["${key}"]`,
    `x-goog-api-key: ${key}`,
    `x-api-key: Bearer ${key}`,
    `accept: a\\nx-api-key: ${key}\\nhost: b`,
  ])("hides the value of an API key header in every text: %s", (text) => {
    const recorder = start();
    recorder.beginTurn(`Use ${text} here.`);
    recorder.observeTrace(event("run.started", {}));
    recorder.endTurn({ assistantText: text, status: "failed", error: text });
    recorder.flush();
    recorder.dispose();
    for (const file of [atif, out]) {
      const written = readFileSync(file, "utf8");
      expect(written).not.toContain(key);
      expect(written).toMatch(/api-key/iu);
      expect(written).toContain("[redacted]");
    }
  });

  it("hides it in tool arguments and tool results, under the header's name and inside a command", () => {
    const recorder = start();
    recorder.beginTurn("Call it.");
    recorder.observeTrace(event("run.started", {}));
    const input = {
      command: `curl -H "x-api-key: ${key}" https://example.test`,
      headers: { "x-api-key": key, "X-Goog-Api-Key": [key, key], accept: "text/plain" },
    };
    const call = { callId: "call-1", name: "fetch", ok: true };
    for (const [kind, detail] of [
      ["tool.started", { arguments: input }],
      ["tool.finished", { result: input }],
    ] as const) {
      const seen = event(kind, call);
      details.set(seen, detail);
      recorder.observeTrace(seen);
    }
    recorder.flush();
    recorder.dispose();
    const step = recorder.build().steps[1]!;
    const hidden = {
      command: `curl -H "x-api-key: [redacted]" https://example.test`,
      headers: {
        "x-api-key": "[redacted]",
        "X-Goog-Api-Key": ["[redacted]", "[redacted]"],
        accept: "text/plain",
      },
    };
    expect(step.tool_calls![0]!.arguments).toEqual(hidden);
    expect(JSON.parse(step.observation!.results[0]!.content)).toEqual(hidden);
    expect(readFileSync(atif, "utf8")).not.toContain(key);
    expect(readFileSync(out, "utf8")).not.toContain(key);
  });

  it("leaves text that only names the header as it is", () => {
    const text = "Send the x-api-key header; allow x-api-key, content-type.";
    const recorder = start();
    recorder.beginTurn(text);
    recorder.dispose();
    expect(recorder.build().steps[0]!.message).toBe(text);
  });

  it("takes no launch variable that only Object.prototype holds", () => {
    const planted = {
      OMEGA_REASONING_EFFORT: "high",
      OMEGA_CONTEXT_WINDOW: "4096",
      OMEGA_MAX_OUTPUT_TOKENS: "16",
      OMEGA_ATIF_PATH: "planted.json",
      OMEGA_TRAJECTORY_OUT: "planted.json",
    };
    const answers = polluted(planted, () => [
      resolveLaunchReasoningEffort([], {}),
      resolvePositiveIntLaunchOption([], "--context-window", {}, ["OMEGA_CONTEXT_WINDOW"]),
      resolvePositiveIntLaunchOption([], "--max-output-tokens", {}, ["OMEGA_MAX_OUTPUT_TOKENS"]),
      resolveAtifPath([], {}),
      claimTrajectoryOut(),
    ]);
    expect(answers).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(resolveLaunchReasoningEffort([], planted)?.wire).toBe("high");
  });

  it("takes no turn status or error that only Object.prototype holds", () => {
    const recorder = start();
    recorder.beginTurn("Hello.");
    polluted({ status: "failed", error: "planted" }, () => recorder.endTurn({}));
    recorder.dispose();
    const { extra } = JSON.parse(readFileSync(out, "utf8"));
    expect(extra.run_status).toBe("completed");
    expect(extra).not.toHaveProperty("error");
  });
});
