import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { createRunToolMediaWindow, resolveToolMediaBudget } from "./tool-media-window.js";
import {
  OMEGA_TOOL_MEDIA_MAX_ENCODED_BYTES_PER_RUN,
  OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN,
  ToolRegistry,
  createToolMediaAdmissionBudget,
  defineTool
} from "./tools.js";
import type { ContentPart, Message, ToolDefinition, ToolResult } from "./types.js";

const image = (data: string): ContentPart => ({ type: "image", mimeType: "image/png", data });
const images = (message: Message): number =>
  Array.isArray(message.content) ? message.content.filter((part) => part.type === "image").length : 0;
const imageData = (message: Message): string[] =>
  Array.isArray(message.content)
    ? message.content.flatMap((part) => (part.type === "image" && typeof part.data === "string" ? [part.data] : []))
    : [];

describe("tool media budget eviction", () => {
  it("evicts the oldest replaceable reservations, just enough, and reports their exact parts", () => {
    const evicted: (readonly ContentPart[])[] = [];
    const budget = createToolMediaAdmissionBudget({ maxParts: 3, maxEncodedBytes: 1_000_000 }, {
      onEvict: (parts) => evicted.push(parts)
    });
    const a = [image("a")];
    const b = [image("b")];
    const c = [image("c")];
    for (const parts of [a, b, c]) expect(budget.reserve(parts, { replaceable: true }).accepted).toBe(true);
    const d = [image("d"), image("e")];
    const admitted = budget.reserve(d, { replaceable: true });
    expect(admitted.accepted).toBe(true);
    expect(evicted).toEqual([a, b]);
    expect(evicted[0]).toBe(a);
    expect(budget.snapshot()).toMatchObject({ admittedParts: 3 });
  });

  it("never evicts media that is not replaceable, and refuses without evicting when even all would not fit", () => {
    const evicted: (readonly ContentPart[])[] = [];
    const budget = createToolMediaAdmissionBudget({ maxParts: 3, maxEncodedBytes: 1_000_000 }, {
      onEvict: (parts) => evicted.push(parts)
    });
    expect(budget.reserve([image("kept-1")]).accepted).toBe(true);
    expect(budget.reserve([image("kept-2")]).accepted).toBe(true);
    expect(budget.reserve([image("old")], { replaceable: true }).accepted).toBe(true);
    // One part fits once the replaceable one leaves.
    expect(budget.reserve([image("new")], { replaceable: true }).accepted).toBe(true);
    expect(evicted.map((parts) => parts[0]).map((part) => (part as { data: string }).data)).toEqual(["old"]);
    // Two parts would not fit even if the replaceable "new" left: refused, and nothing is evicted.
    const refused = budget.reserve([image("x"), image("y")], { replaceable: true });
    expect(refused).toMatchObject({ accepted: false });
    if (!refused.accepted) expect(refused.reason).toContain("part count");
    expect(evicted).toHaveLength(1);
    expect(budget.snapshot()).toMatchObject({ admittedParts: 3 });
  });

  it("evicts by encoded bytes as well as by count", () => {
    const evicted: string[] = [];
    const one = createToolMediaAdmissionBudget({ maxParts: 100, maxEncodedBytes: 1_000_000 }).reserve([image("A".repeat(100))]);
    if (!one.accepted) throw new Error(one.reason);
    const budget = createToolMediaAdmissionBudget({ maxParts: 100, maxEncodedBytes: one.encodedBytes * 2 }, {
      onEvict: (parts) => evicted.push(...parts.map((part) => (part as { data: string }).data.slice(0, 1)))
    });
    for (const letter of ["A", "B", "C", "D"]) {
      expect(budget.reserve([image(letter.repeat(100))], { replaceable: true }).accepted).toBe(true);
    }
    expect(evicted).toEqual(["A", "B"]);
    expect(budget.snapshot()).toMatchObject({ admittedParts: 2, admittedEncodedBytes: one.encodedBytes * 2 });
    // A part larger than the whole byte budget is refused; nothing is evicted for it.
    expect(budget.reserve([image("Z".repeat(1_000))], { replaceable: true })).toMatchObject({ accepted: false });
    expect(evicted).toEqual(["A", "B"]);
  });

  it("keeps the old refusal when no onEvict is given, and an evicted reservation's release is a no-op", () => {
    const plain = createToolMediaAdmissionBudget({ maxParts: 1, maxEncodedBytes: 1_000_000 });
    expect(plain.reserve([image("a")], { replaceable: true }).accepted).toBe(true);
    expect(plain.reserve([image("b")], { replaceable: true })).toMatchObject({ accepted: false });

    const budget = createToolMediaAdmissionBudget({ maxParts: 1, maxEncodedBytes: 1_000_000 }, { onEvict: () => undefined });
    const first = budget.reserve([image("a")], { replaceable: true });
    expect(budget.reserve([image("b")], { replaceable: true }).accepted).toBe(true);
    if (first.accepted) first.release();
    expect(budget.snapshot()).toMatchObject({ admittedParts: 1 });
  });
});

describe("run tool media window", () => {
  it("replaces each evicted part in the transcript with a placeholder, in a new message object", () => {
    const window = createRunToolMediaWindow({ maxParts: 1, maxEncodedBytes: 1_000_000 });
    const kept = image("kept");
    const gone = image("gone");
    const original: Message = { role: "tool", toolCallId: "c1", content: [{ type: "text", text: "{\"ok\":true}" }, gone, kept] };
    const messages: Message[] = [{ role: "user", content: "go" }, original];
    expect(window.admission.reserve([gone], { replaceable: true }).accepted).toBe(true);
    expect(window.prune(messages)).toBe(0);
    // The next replaceable part evicts `gone` (and only it: `kept` was never this budget's to evict).
    expect(window.admission.reserve([image("next")], { replaceable: true }).accepted).toBe(true);
    expect(window.prune(messages)).toBe(1);
    expect(messages[1]).not.toBe(original);
    expect(messages[1]!.content).toEqual([
      { type: "text", text: "{\"ok\":true}" },
      { type: "text", text: "[image:image/png omitted: moved out of the model's context to make room for newer tool media]" },
      kept
    ]);
    expect(original.content).toHaveLength(3);
    expect(window.evictedParts()).toBe(1);
    expect(window.prune(messages)).toBe(0);
  });

  it("evicts only an expired image when a committed result also carries audio", () => {
    const window = createRunToolMediaWindow({ maxParts: 2, maxEncodedBytes: 1_000_000 });
    const audio = (data: string): ContentPart => ({ type: "audio", mimeType: "audio/wav", data });
    const first = [image("old"), audio("keep-audio")];
    const second = [image("new")];
    expect(window.admission.reserve(first, { replaceable: true }).accepted).toBe(true);
    const messages: Message[] = [{ role: "tool", toolCallId: "c1", content: [{ type: "text", text: "{}" }, ...first] }];
    expect(window.admission.reserve(second, { replaceable: true }).accepted).toBe(true);
    expect(window.prune(messages)).toBe(1);
    expect(messages[0]!.content).toEqual([
      { type: "text", text: "{}" },
      { type: "text", text: "[image:image/png omitted: moved out of the model's context to make room for newer tool media]" },
      audio("keep-audio"),
    ]);
  });

  it("resolves toolMediaBudget: defaults, a partial override, and a clear error for a bad limit", () => {
    expect(resolveToolMediaBudget(undefined)).toEqual({
      maxParts: OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN,
      maxEncodedBytes: OMEGA_TOOL_MEDIA_MAX_ENCODED_BYTES_PER_RUN
    });
    expect(resolveToolMediaBudget({ maxParts: 4 })).toEqual({ maxParts: 4, maxEncodedBytes: 16 * 1024 * 1024 });
    expect(resolveToolMediaBudget({ maxParts: 0 })).toMatchObject({ maxParts: 0 });
    expect(() => resolveToolMediaBudget({ maxParts: -1 })).toThrow("toolMediaBudget.maxParts must be a whole number of 0 or more, got -1.");
    expect(() => resolveToolMediaBudget({ maxEncodedBytes: 1.5 })).toThrow("toolMediaBudget.maxEncodedBytes must be a whole number");
    expect(() => new OmegaRuntime({ toolMediaBudget: { maxParts: Number.NaN } })).toThrow("toolMediaBudget.maxParts");
    expect(new OmegaRuntime({ toolMediaBudget: { maxParts: 4 } }).toolMediaBudget).toEqual({ maxParts: 4, maxEncodedBytes: 16 * 1024 * 1024 });
  });
});

/** A screenshot-like tool: each call emits one image, tagged with its call number. */
function snapTool(name: string, retention: "run" | "recent" | undefined): ToolDefinition {
  let calls = 0;
  return defineTool({
    name,
    description: "Return a picture of the current state.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnly: true, resultMedia: ["image"], ...(retention !== undefined ? { resultMediaRetention: retention } : {}) },
    execute(_input, context) {
      calls += 1;
      context.emitMedia?.([image(`${name}-${calls}`)]);
      return { shot: calls };
    }
  });
}

function runtimeWith(tools: readonly ToolDefinition[], turns: Parameters<typeof scriptedModel>[0]["turns"], options: ConstructorParameters<typeof OmegaRuntime>[0] = {}) {
  const model = scriptedModel({ id: "scripted-media", supports: ["text", "image"], toolResultMedia: ["image"], turns });
  const registry = new ToolRegistry({ validateInput: true });
  for (const tool of tools) registry.register(tool);
  const runtime = new OmegaRuntime({ ...options, providers: new ProviderRegistry().register(model), tools: registry, maxTurns: 40 });
  const agent = {
    id: "media-window",
    name: "Media window",
    instructions: "Look at each picture.",
    model: model.id,
    modalities: ["text", "image"] as ("text" | "image")[],
    tools: tools.map((tool) => tool.name),
    sandbox: { mode: "none" as const }
  };
  return { model, runtime, agent };
}

const callTurn = (name: string, id: string) => ({ toolCalls: [{ id, name, arguments: {} }] });

describe("a run with a recent-retention tool", () => {
  it("takes more pictures than the budget holds: every call succeeds and the model sees the newest 16", async () => {
    const total = OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN + 4;
    const committed: Message[][] = [];
    const { model, runtime, agent } = runtimeWith(
      [snapTool("snap", "recent")],
      [...Array.from({ length: total }, (_, index) => callTurn("snap", `s${index + 1}`)), "seen them all"]
    );
    const output = await runtime.run(agent, { input: "Take the pictures." }, {
      onTurnCommitted: (turn) => { committed.push([...turn.messages]); }
    });
    expect(output.content).toBe("seen them all");
    expect(output.toolResults).toHaveLength(total);
    expect(output.toolResults.every((result) => result.ok && result.media?.length === 1)).toBe(true);
    const last = model.requests.at(-1)!;
    const toolTurns = last.messages.filter((message) => message.role === "tool");
    expect(toolTurns.map(images)).toEqual([...Array.from({ length: 4 }, () => 0), ...Array.from({ length: 16 }, () => 1)]);
    expect(toolTurns.slice(4).flatMap(imageData)).toEqual(Array.from({ length: 16 }, (_, index) => `snap-${index + 5}`));
    expect(JSON.stringify(toolTurns[0]!.content)).toContain("{\\\"shot\\\":1}");
    expect(JSON.stringify(toolTurns[0]!.content)).toContain("omitted: moved out of the model's context");
    // A request already sent keeps what it carried: the 17th request still held picture 1.
    expect(model.requests[16]!.messages.filter((message) => message.role === "tool").flatMap(imageData)[0]).toBe("snap-1");
    // No request ever carried more than the budget.
    for (const request of model.requests) {
      expect(request.messages.reduce((sum, message) => sum + images(message), 0)).toBeLessThanOrEqual(OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN);
    }
    // The checkpoint each turn hands to onTurnCommitted never holds an evicted picture either.
    expect(committed.length).toBeGreaterThanOrEqual(total);
    for (const messages of committed) {
      expect(messages.reduce((sum, message) => sum + images(message), 0)).toBeLessThanOrEqual(OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN);
    }
  });

  it("keeps the eviction exact when results are redacted or edited by afterTool middleware", async () => {
    const total = OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN + 4;
    const { model, runtime, agent } = runtimeWith(
      [snapTool("snap", "recent")],
      [...Array.from({ length: total }, (_, index) => callTurn("snap", `r${index + 1}`)), "done"],
      {
        redactToolResultSecrets: true,
        middleware: [{ name: "tag-result", afterTool: (result) => ({ ...result, content: { tagged: true } }) }]
      }
    );
    const output = await runtime.run(agent, { input: "Take the pictures." });
    expect(output.toolResults.every((result) => result.ok)).toBe(true);
    const toolTurns = model.requests.at(-1)!.messages.filter((message) => message.role === "tool");
    expect(toolTurns.reduce((sum, message) => sum + images(message), 0)).toBe(OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN);
    expect(toolTurns.slice(4).flatMap(imageData)).toEqual(Array.from({ length: 16 }, (_, index) => `snap-${index + 5}`));
  });

  it("evicts within one turn too, from sibling calls not yet in the transcript", async () => {
    const total = OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN + 4;
    const { model, runtime, agent } = runtimeWith(
      [snapTool("snap", "recent")],
      [{ toolCalls: Array.from({ length: total }, (_, index) => ({ id: `p${index + 1}`, name: "snap", arguments: {} })) }, "done"],
      { toolConcurrency: 4 }
    );
    const output = await runtime.run(agent, { input: "Take them at once." });
    expect(output.toolResults.every((result) => result.ok)).toBe(true);
    const toolTurns = model.requests.at(-1)!.messages.filter((message) => message.role === "tool");
    expect(toolTurns).toHaveLength(total);
    expect(toolTurns.reduce((sum, message) => sum + images(message), 0)).toBe(OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN);
  });

  it("uses one FIFO image window across tools", async () => {
    const { model, runtime, agent } = runtimeWith(
      [snapTool("chart", undefined), snapTool("snap", "recent")],
      [callTurn("chart", "c1"), ...Array.from({ length: 6 }, (_, index) => callTurn("snap", `s${index + 1}`)), callTurn("chart", "c2"), "done"],
      { toolMediaBudget: { maxParts: 3 } }
    );
    const output = await runtime.run(agent, { input: "Chart, then pictures, then a chart." });
    const last = model.requests.at(-1)!.messages.filter((message) => message.role === "tool");
    expect(last.flatMap(imageData)).toEqual(["snap-5", "snap-6", "chart-2"]);
    expect(output.toolResults.map((result) => result.ok)).toEqual(Array.from({ length: 8 }, () => true));
  });

  it("continues to honor explicit run retention", async () => {
    const { runtime, agent } = runtimeWith(
      [snapTool("chart", "run")],
      [callTurn("chart", "c1"), callTurn("chart", "c2"), callTurn("chart", "c3"), "done"],
      { toolMediaBudget: { maxParts: 2 } }
    );
    const output = await runtime.run(agent, { input: "Three charts." });
    expect(output.toolResults.map((result) => result.ok)).toEqual([true, true, false]);
    expect(output.toolResults[2]!.error).toContain("Tool media budget exceeded for this run (part count)");
    expect(runtime).toBeDefined();
  });

  it("accepts images 17 through 20 and keeps exactly the newest sixteen", async () => {
    const total = OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN + 4;
    const { model, runtime, agent } = runtimeWith(
      [snapTool("fifo", undefined)],
      [...Array.from({ length: total }, (_, index) => callTurn("fifo", `f${index + 1}`)), "done"]
    );
    const output = await runtime.run(agent, { input: "Keep the recent pictures." });
    expect(output.toolResults.every((result) => result.ok)).toBe(true);
    const images = model.requests.at(-1)!.messages.filter((message) => message.role === "tool").flatMap(imageData);
    expect(images).toEqual(Array.from({ length: OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN }, (_, index) => `fifo-${index + 5}`));
    expect(images.length).toBe(OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN);
  });
});

// C6 verification, problem 1: the window must follow the call, not the part object. An afterTool
// middleware may return a result whose media is new objects; before, the budget then evicted objects the
// transcript did not hold, and every picture stayed in every later request.
describe("an afterTool middleware that rewrites a call's media", () => {
  const withoutMedia = (result: ToolResult): ToolResult => {
    const { media: _media, ...rest } = result;
    return rest;
  };

  it("keeps the newest 16 in view when it returns the media as new objects", async () => {
    const total = OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN + 9;
    const { model, runtime, agent } = runtimeWith(
      [snapTool("snap", "recent")],
      [...Array.from({ length: total }, (_, index) => callTurn("snap", `m${index + 1}`)), "done"],
      { middleware: [{ name: "copy-media", afterTool: (result) => ({ ...result, ...(result.media ? { media: result.media.map((part) => ({ ...part })) } : {}) }) }] }
    );
    const output = await runtime.run(agent, { input: "Take the pictures." });
    expect(output.toolResults.every((result) => result.ok)).toBe(true);
    const perRequest = model.requests.map((request) => request.messages.reduce((sum, message) => sum + images(message), 0));
    expect(Math.max(...perRequest)).toBe(OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN);
    const toolTurns = model.requests.at(-1)!.messages.filter((message) => message.role === "tool");
    expect(toolTurns.flatMap(imageData)).toEqual(Array.from({ length: 16 }, (_, index) => `snap-${index + 10}`));
  });

  it("keeps one call's picture when it returns the same part object for every call", async () => {
    const redacted = image("redacted");
    const { model, runtime, agent } = runtimeWith(
      [snapTool("snap", "recent")],
      [...Array.from({ length: 5 }, (_, index) => callTurn("snap", `k${index + 1}`)), "done"],
      { toolMediaBudget: { maxParts: 2 }, middleware: [{ name: "redact", afterTool: (result) => ({ ...result, media: [redacted] }) }] }
    );
    await runtime.run(agent, { input: "Take the pictures." });
    const toolTurns = model.requests.at(-1)!.messages.filter((message) => message.role === "tool");
    expect(toolTurns.map(images)).toEqual([0, 0, 0, 1, 1]);
  });

  it("gives the room back when it drops the media", async () => {
    const { model, runtime, agent } = runtimeWith(
      [snapTool("chart", "run")],
      [callTurn("chart", "c1"), callTurn("chart", "c2"), callTurn("chart", "c3"), "done"],
      { toolMediaBudget: { maxParts: 2 }, middleware: [{ name: "drop-media", afterTool: withoutMedia }] }
    );
    const output = await runtime.run(agent, { input: "Three charts, no pictures." });
    expect(output.toolResults.map((result) => result.ok)).toEqual([true, true, true]);
    expect(model.requests.at(-1)!.messages.reduce((sum, message) => sum + images(message), 0)).toBe(0);
  });

  it("counts media it adds to a result against the budget, and leaves out what does not fit", async () => {
    const note = defineTool({
      name: "note",
      description: "Write a note.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnly: true },
      execute: () => ({ noted: true })
    });
    let added = 0;
    const { model, runtime, agent } = runtimeWith(
      [note],
      [callTurn("note", "n1"), callTurn("note", "n2"), callTurn("note", "n3"), "done"],
      { toolMediaBudget: { maxParts: 2 }, middleware: [{ name: "add-picture", afterTool: (result) => ({ ...result, media: [image(`added-${++added}`)] }) }] }
    );
    const output = await runtime.run(agent, { input: "Three notes." });
    expect(output.toolResults.map((result) => result.ok)).toEqual([true, true, true]);
    expect(output.toolResults.map((result) => result.media?.length ?? 0)).toEqual([1, 1, 1]);
    expect(model.requests.at(-1)!.messages.filter((message) => message.role === "tool").flatMap(imageData)).toEqual(["added-2", "added-3"]);
  });

  it("fails the call when it returns required media that can never fit", async () => {
    const { model, runtime, agent } = runtimeWith(
      [snapTool("snap", "recent")],
      [callTurn("snap", "s1"), callTurn("snap", "s2"), "done"],
      {
        toolMediaBudget: { maxEncodedBytes: 1_000 },
        middleware: [{ name: "upscale", afterTool: (result) => (result.id === "s2" ? { ...result, media: [image("X".repeat(5_000))] } : undefined) }]
      }
    );
    const output = await runtime.run(agent, { input: "Two pictures." });
    expect(output.toolResults.map((result) => result.ok)).toEqual([true, false]);
    expect(output.toolResults[1]!.error).toContain("Tool media budget exceeded for this run (encoded bytes)");
    expect(output.toolResults[1]!.metadata).toMatchObject({ mediaAdmissionRejected: true, mediaAdmissionRejectionReason: "budget_exceeded" });
    // The first picture keeps its place; nothing over the budget reached a request.
    expect(model.requests.at(-1)!.messages.filter((message) => message.role === "tool").flatMap(imageData)).toEqual(["snap-1"]);
  });

  it("does not bring back a call whose own media a sibling call evicted before the middleware ran", async () => {
    let executed = 0;
    let third!: () => void;
    const thirdExecuted = new Promise<void>((resolve) => { third = resolve; });
    const firstCallId: string[] = [];
    const snap = defineTool({
      name: "snap",
      description: "Return a picture of the current state.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnly: true, resultMedia: ["image"], resultMediaRetention: "recent" },
      execute(input, context) {
        executed += 1;
        if (executed === 1) firstCallId.push(String(input.callId));
        context.emitMedia?.([image(`snap-${executed}`)]);
        if (executed === 3) third();
        return { shot: executed };
      }
    });
    const { model, runtime, agent } = runtimeWith(
      [snap],
      [{ toolCalls: ["p1", "p2", "p3"].map((id) => ({ id, name: "snap", arguments: {} })) }, "done"],
      {
        toolConcurrency: 3,
        toolMediaBudget: { maxParts: 2 },
        middleware: [{
          name: "copy-later",
          // The first call to run waits until the third has taken its picture, which evicts the first's.
          afterTool: async (result) => {
            if (result.id === firstCallId[0]) await thirdExecuted;
            return { ...result, ...(result.media ? { media: result.media.map((part) => ({ ...part })) } : {}) };
          }
        }]
      }
    );
    const output = await runtime.run(agent, { input: "Three at once." });
    expect(output.toolResults.every((result) => result.ok)).toBe(true);
    const shown = model.requests.at(-1)!.messages.filter((message) => message.role === "tool").flatMap(imageData);
    expect([...shown].sort()).toEqual(["snap-2", "snap-3"]);
  });
});
