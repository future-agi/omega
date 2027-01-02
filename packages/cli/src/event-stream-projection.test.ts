import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject, TraceEvent } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventStream } from "./event-stream.js";

function capture(start = true) {
  const records: Array<{ type: string; text?: string }> = [];
  const stream = createEventStream(line => records.push(JSON.parse(line)));
  function trace(kind: TraceEvent["kind"], data: JsonObject = {}, runId = "run-1") {
    stream.trace({ id: kind, kind, traceId: "trace-1", runId, timestamp: "2026-01-01T00:00:00Z", data });
  }
  if (start) trace("run.started");
  return {
    stream, trace, records,
    push: (content: string) => stream.model({ kind: "model.stream.delta", content }),
    text: () => records.filter(row => row.type === "model.delta").map(row => row.text).join("")
  };
}

describe("event stream projection", () => {
  it("keeps a refusal and host-owned service metadata in the terminal event", () => {
    const { stream, records } = capture();
    const lease = { id: "server", lifetime: "handoff" as const, pid: 42, startTimeMs: 1700000000000, port: 9000, healthCheck: "/health" };
    stream.finish("completed", "declined", undefined, undefined, undefined, {
      settlement: { status: "refused" }, receipts: [], serviceLeases: [lease],
    });
    expect(records.at(-1)).toMatchObject({ type: "run.finished", settlement: { status: "refused" }, serviceLeases: [lease] });
  });

  it("settles a failure before a delivery exists", () => {
    const { stream, records } = capture();
    stream.finish("failed", undefined, "failed to start");
    expect(records.at(-1)).toMatchObject({ type: "run.finished", settlement: { status: "failed" }, serviceLeases: [] });
  });

  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-projection-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it.each([true, false])("flushes unfinished text before a failure terminal (failure traced: %s)", traced => {
    const { stream, trace, push, records, text } = capture();
    push("Partial answer: ");
    push("unfinished");
    if (traced) trace("run.failed");
    stream.finish("failed", undefined, "provider stopped");
    expect(text()).toBe("Partial answer: unfinished");
    expect(records.at(-1)).toMatchObject({ type: "run.finished", status: "failed" });
  });

  describe("an answer that is held back because it may be sent back", () => {
    const part = (content: string) => ({ kind: "model.stream.delta", content }) as const;

    it("is printed once, as a part, when the run fails in it", () => {
      const { stream, trace, records, text } = capture();
      trace("model.requested");
      stream.heldBack(part("A part of "));
      stream.heldBack({ kind: "model.stream.retracted" });
      stream.retried(2);
      stream.heldBack(part("Another part "));
      stream.heldBack(part("of the ans"));
      stream.heldBack({ kind: "model.stream.retracted" }); // sent a third time, and nothing came
      trace("run.failed");
      expect(text()).toBe("");
      stream.finish("failed", undefined, "provider stopped");
      stream.finish("failed", undefined, "again");
      expect(text()).toBe("Another part of the ans");
      expect(records.map(row => row.type)).toEqual(["run.started", "run.retry", "model.delta", "model.delta", "run.finished"]);
    });

    it.each(["completed", "interrupted"] as const)("is not printed when the run is %s", status => {
      const { stream, trace, text } = capture();
      trace("model.requested");
      stream.heldBack(part("private draft"));
      stream.finish(status);
      expect(text()).toBe("");
    });

    it("is not printed when it came whole, because a check may have refused it", () => {
      const { stream, trace, text } = capture();
      trace("model.requested");
      stream.heldBack(part("refused draft"));
      stream.heldBack({ kind: "model.stream.completed" });
      trace("model.requested");
      trace("run.failed");
      stream.finish("failed", undefined, "provider stopped");
      expect(text()).toBe("");
    });

    it.each([
      ["directly", []],
      ["after a reply without text", [""]],
      ["and its request was sent again", [undefined]],
    ])("is not printed when it goes on with a reply that was cut, %s", (_when, between) => {
      const { stream, trace, records, text } = capture();
      trace("model.requested");
      stream.heldBack(part("The first half of a wo"));
      stream.heldBack({ kind: "model.stream.completed" });
      trace("model.responded", { hasToolCalls: false, outputTruncated: true });
      trace("model.requested");
      for (const reply of between) {
        if (reply === undefined) stream.heldBack({ kind: "model.stream.retracted" });
        else {
          stream.heldBack({ kind: "model.stream.completed" });
          trace("model.responded", { hasToolCalls: false });
          trace("model.requested");
        }
      }
      stream.heldBack(part("rd and the rest"));
      trace("run.failed");
      stream.finish("failed", undefined, "provider stopped");
      expect(text()).toBe("");
      expect(records.at(-1)).toMatchObject({ type: "run.finished", status: "failed" });
    });

    it.each([
      ["the cut reply called a tool", [{ hasToolCalls: true, outputTruncated: true }]],
      ["a whole reply came after the cut one", [{ hasToolCalls: false, outputTruncated: true }, { hasToolCalls: false }]],
    ])("is printed when %s", (_when, replies) => {
      const { stream, trace, text } = capture();
      for (const data of replies) {
        trace("model.requested");
        stream.heldBack(part("draft"));
        stream.heldBack({ kind: "model.stream.completed" });
        trace("model.responded", data);
      }
      trace("model.requested");
      stream.heldBack(part("A new answ"));
      trace("run.failed");
      stream.finish("failed", undefined, "provider stopped");
      expect(text()).toBe("A new answ");
    });

    it("is screened like every other text", () => {
      const { stream, trace, text } = capture();
      trace("model.requested");
      stream.heldBack(part(`key ${["AKIA", "ABCDEFGH23456789"].join("")} end`));
      stream.finish("failed", undefined, "provider stopped");
      expect(text()).toContain("key ");
      expect(text()).not.toContain("ABCDEFGH23456789");
    });
  });

  it.each(["basic", "secret", "token"])("streams ordinary prose after the word %s before completion", word => {
    const { stream, push, text } = capture();
    const prose = `This is a ${word} example. `;
    push(prose);
    push("The explanation continues. ");
    try {
      expect(text()).toContain(`${prose}The explanation`);
    } finally {
      stream.close();
    }
  });

  it("screens an HTTP Basic credential in a terminal error string", () => {
    const credential = Buffer.from("fixture:fictional-password").toString("base64");
    const { stream, records } = capture();
    stream.finish("failed", undefined, `Request failed using Basic ${credential}`);
    expect(records.at(-1)).toMatchObject({ type: "run.finished", error: expect.stringContaining("Request failed") });
    expect(JSON.stringify(records)).not.toContain(credential);
  });

  it.each([
    { label: "known environment value", parts: ["fixtureCobalt", "Lantern0099"], fromEnv: true },
    { label: "synthetic sk-shaped value", parts: ["s", "k-synthetic-", "CobaltLantern0099"], fromEnv: false }
  ])("screens a split $label even when the run fails mid-word", ({ parts, fromEnv }) => {
    if (fromEnv) vi.stubEnv("OPENAI_API_KEY", parts.join(""));
    const { stream, trace, push, text } = capture();
    push("Probe: ");
    for (const part of parts) push(part);
    trace("run.failed");
    stream.finish("failed");
    expect(text()).toMatch(/^Probe: .*redacted/i);
    expect(text()).not.toMatch(/Cobalt|Lantern/);
  });

  it.each([true, false])("waits for held release, including generate-only completion (streaming: %s)", streaming => {
    const { stream, push, trace, records } = capture();
    trace("model.responded");
    expect(records.map(r => r.type)).toEqual(["run.started"]);
    if (streaming) push("accepted");
    stream.model({ kind: "model.stream.completed", response: { content: "accepted" } });
    trace("run.finished");
    stream.finish("completed");
    expect(records.map(r => r.type)).toEqual(["run.started", ...(streaming ? ["model.delta"] : []), "model.completed", "run.finished"]);
  });

  it("closes an early interrupt without inventing a runtime ID", () => {
    const { stream, records } = capture(false);
    stream.close(); stream.finish("interrupted"); stream.finish("interrupted");
    expect(records.map(r => r.type)).toEqual(["run.started", "run.finished"]);
    expect(records[0]).not.toHaveProperty("run_id");
    expect(records[1]).toMatchObject({ status: "interrupted" });
  });

  it("only an explicit retry can bind a new root after settlement", () => {
    const { stream, trace, records } = capture();
    trace("run.failed");
    trace("run.started", {}, "late-child"); trace("tool.started", {}, "late-child");
    stream.beginAttempt(2);
    trace("run.started", {}, "retry"); trace("tool.started", {}, "retry");
    stream.finish("completed");
    expect(records.map(r => r.type)).toEqual(["run.started", "run.retry", "tool.started", "run.finished"]);
    expect(records[1]).toMatchObject({ attempt: 2 });
  });

  it("preserves only the known truncation fields from the root", () => {
    const { stream, trace, records } = capture();
    trace("run.finished", { outputTruncation: { reason: "byte_limit", limitBytes: 8, keptBytes: 7, originalBytes: 9, raw: "private" } });
    stream.close(); stream.finish("completed", "partial");
    expect(records.at(-1)).toHaveProperty("outputTruncation", { reason: "byte_limit", limitBytes: 8, keptBytes: 7, originalBytes: 9 });
  });

  it("preserves numeric usage and cost on turn.completed", () => {
    const { stream, records } = capture();
    const usage = { inputTokens: 8, outputTokens: 3, reasoningTokens: 0, totalTokens: 11 };
    stream.turn(usage, 0.001);
    stream.finish("completed");
    expect(records.find(row => row.type === "turn.completed")).toMatchObject({ usage, cost_usd: 0.001 });
  });
});
