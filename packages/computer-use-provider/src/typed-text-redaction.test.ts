import { afterEach, describe, expect, it } from "vitest";

import { parseComputerAction } from "./actions.js";
import { ComputerUseController } from "./controller.js";
import { ComputerUseSessionRecord, formatComputerUseEvent } from "./session-record.js";
import { renderComputerUseReplayHtml } from "./session-replay.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";

const ENV = "OMEGA_COMPUTER_USE_REDACT_TYPED_TEXT";
const SECRET = "hunter2-very-secret";
const screen = { width: 1280, height: 800 };

afterEach(() => {
  delete process.env[ENV];
});

async function run(record: ComputerUseSessionRecord, action: Parameters<ComputerUseController["perform"]>[0]) {
  const controller = new ComputerUseController({ desktop: new RecordingDesktop(), record, settleMs: 0, policy: { approvalThreshold: "none" } as never });
  await controller.start();
  await controller.perform(action, { tool: "computer_type", approvalDecided: true });
  return record;
}

describe("write-time redaction of typed text (redactTypedText)", () => {
  it("keeps no typed text in the record when the session option is on", async () => {
    const record = await run(new ComputerUseSessionRecord({ redactTypedText: true }), { type: "type", text: SECRET });
    expect(JSON.stringify(record.events())).not.toContain(SECRET);
    const line = record.events().map(formatComputerUseEvent).join("\n");
    expect(line).toContain(`type (${SECRET.length} characters)`);
    expect(line).not.toContain(SECRET);
  });

  it("is turned on for the process by OMEGA_COMPUTER_USE_REDACT_TYPED_TEXT=1 and stays on", async () => {
    process.env[ENV] = "1";
    const record = new ComputerUseSessionRecord();
    delete process.env[ENV];
    await run(record, { type: "type", text: SECRET });
    expect(JSON.stringify(record.events())).not.toContain(SECRET);
  });

  it("hides hidden key rows as a count and keeps chords", async () => {
    const record = new ComputerUseSessionRecord({ redactTypedText: true });
    record.append({ kind: "action", action: { type: "key", keys: "h u n t e r 2" } });
    record.append({ kind: "action", action: { type: "key", keys: "ctrl+s" } });
    const lines = record.events().map(formatComputerUseEvent);
    expect(lines[0]).toContain("key (7 keys)");
    expect(JSON.stringify(record.events()[0])).not.toContain("h u n t e r");
    expect(lines[1]).toContain("key ctrl+s");
  });

  it("reads the option as an own boolean", () => {
    const inherited = Object.create({ redactTypedText: true }) as { redactTypedText?: boolean };
    const record = new ComputerUseSessionRecord(inherited);
    const event = record.append({ kind: "action", action: { type: "type", text: SECRET } });
    expect(JSON.stringify(event)).toContain(SECRET);
  });
});

describe("the password guard", () => {
  it("parses an own sensitive flag on a type action", () => {
    expect(parseComputerAction({ type: "type", text: "x", sensitive: true }, screen)).toEqual({ type: "type", text: "x", sensitive: true });
    expect(parseComputerAction({ type: "type", text: "x" }, screen)).toEqual({ type: "type", text: "x" });
  });

  it("stores a sensitive type action redacted with the option off", async () => {
    const record = await run(new ComputerUseSessionRecord(), { type: "type", text: SECRET, sensitive: true } as never);
    expect(JSON.stringify(record.events())).not.toContain(SECRET);
    expect(record.events().map(formatComputerUseEvent).join("\n")).toContain(`type (${SECRET.length} characters)`);
  });

  it("stores an unclassified type action as typed", async () => {
    const record = await run(new ComputerUseSessionRecord(), { type: "type", text: SECRET });
    expect(JSON.stringify(record.events())).toContain(SECRET);
  });
});

describe("replay default", () => {
  it("shows kept text by default and hides it with showTypedText: false", async () => {
    const record = await run(new ComputerUseSessionRecord(), { type: "type", text: "hello" });
    expect(await renderComputerUseReplayHtml(record.events())).toContain("hello");
    const hidden = await renderComputerUseReplayHtml(record.events(), { showTypedText: false });
    expect(hidden).not.toContain("hello");
    expect(hidden).toContain("type (5 characters)");
  });

  it("renders a redacted row as its marker", async () => {
    const record = await run(new ComputerUseSessionRecord({ redactTypedText: true }), { type: "type", text: SECRET });
    const html = await renderComputerUseReplayHtml(record.events());
    expect(html).toContain(`type (${SECRET.length} characters)`);
    expect(html).not.toContain(SECRET);
  });
});

describe("review follow-ups", () => {
  it("hides the reason of a refused call that has no parsed action", () => {
    const record = new ComputerUseSessionRecord({ redactTypedText: true });
    record.append({ kind: "action.refused", tool: "computer_key", detail: `'${SECRET}' is not a key name` });
    expect(JSON.stringify(record.events())).not.toContain(SECRET);
  });
  it("hides a held key that is not a chord", () => {
    const record = new ComputerUseSessionRecord({ redactTypedText: true });
    record.append({ kind: "action", action: { type: "hold_key", key: "p", duration: 0 } });
    expect(record.events().map(formatComputerUseEvent).join()).toContain("hold_key (hidden)");
    expect(JSON.stringify(record.events())).not.toContain('"p"');
  });
  it("stores the fields it checked, not a getter that changes", () => {
    let n = 0;
    const record = new ComputerUseSessionRecord({ redactTypedText: true });
    record.append({ kind: "action", action: { type: "key", get keys() { return n++ === 0 ? "ctrl+s" : SECRET; } } as never });
    expect(JSON.stringify(record.events())).not.toContain(SECRET);
  });
});

describe("what a model-visible tool result and a replay show", () => {
  it("computer_type does not echo typed text in its result when sensitive is true or redaction is on", async () => {
    const { createComputerUseTools } = await import("./tools.js");
    for (const [record, args] of [
      [new ComputerUseSessionRecord(), { text: SECRET, sensitive: true }],
      [new ComputerUseSessionRecord({ redactTypedText: true }), { text: SECRET }]
    ] as const) {
      const controller = new ComputerUseController({ desktop: new RecordingDesktop(), record, settleMs: 0 });
      const tool = createComputerUseTools(controller).find((t) => t.name === "computer_type")!;
      const result = await tool.execute(args as never, { media: [], emitMedia: () => ({ accepted: true }) } as never);
      expect(JSON.stringify(result)).not.toContain(SECRET.slice(0, 10));
      expect(JSON.stringify(result)).toContain(`type (${SECRET.length} characters)`);
    }
  });

  it("computer_type still describes the text when neither applies", async () => {
    const { createComputerUseTools } = await import("./tools.js");
    const controller = new ComputerUseController({ desktop: new RecordingDesktop(), settleMs: 0 });
    const tool = createComputerUseTools(controller).find((t) => t.name === "computer_type")!;
    const result = await tool.execute({ text: "hello" } as never, { media: [], emitMedia: () => ({ accepted: true }) } as never);
    expect(JSON.stringify(result)).toContain("hello");
  });

  it("showTypedText: false hides a printable hold_key in the row and its detail", async () => {
    const events = [{ protocol: "omega-computer-use-event/v1", seq: 1, at: "2026-01-01T00:00:00.000Z", kind: "action", action: { type: "hold_key", key: "p", duration: 1 }, detail: "held p" }] as never;
    const html = await renderComputerUseReplayHtml(events, { showTypedText: false });
    expect(html).not.toMatch(/hold_key p/);
    expect(html).not.toContain("held p");
    const shown = await renderComputerUseReplayHtml(events, { showTypedText: true });
    expect(shown).toContain("hold_key p");
  });
});

describe("replay of sensitive key rows", () => {
  const row = (action: Record<string, unknown>, extra: Record<string, unknown> = {}) => [{ protocol: "omega-computer-use-event/v1", seq: 1, at: "2026-01-01T00:00:00.000Z", kind: "action", action, ...extra }] as never;

  it("hides a key row that carries sensitive: true even with showTypedText: true", async () => {
    const html = await renderComputerUseReplayHtml(row({ type: "key", keys: "q", sensitive: true }), { showTypedText: true });
    expect(html).not.toMatch(/key q/);
    expect(html).toContain("key (hidden)");
  });

  it("hides a hold_key row and its detail when it carries sensitive: true, with showTypedText: true", async () => {
    const html = await renderComputerUseReplayHtml(row({ type: "hold_key", key: "p", duration: 1, sensitive: true }, { detail: "held p" }), { showTypedText: true });
    expect(html).not.toMatch(/hold_key p/);
    expect(html).not.toContain("held p");
    expect(html).toContain("hold_key (hidden)");
  });

  it("shows a redacted field only when it is a known marker", async () => {
    const known = await renderComputerUseReplayHtml(row({ type: "type", text: "", sensitive: true }, { redacted: "type (7 characters)" }), { showTypedText: true });
    expect(known).toContain("type (7 characters)");
    const forged = await renderComputerUseReplayHtml(row({ type: "type", text: "", sensitive: true }, { redacted: "free text that is not a marker" }), { showTypedText: true });
    expect(forged).not.toContain("free text that is not a marker");
  });
});
