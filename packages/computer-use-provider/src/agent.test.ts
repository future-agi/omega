import { describe, expect, it } from "vitest";
import { scriptedModel } from "@omega/core/testing";

import { createComputerUseAgent } from "./agent.js";
import { formatComputerUseEvent } from "./session-record.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";

const call = (name: string, args: Record<string, unknown>, id: string) => ({ toolCalls: [{ id, name, arguments: args }] });

describe("createComputerUseAgent", () => {
  it("runs a scripted model through the runtime: screenshots reach it as images, refusals as errors", async () => {
    const desktop = new RecordingDesktop(["editor"]);
    const model = scriptedModel({
      id: "scripted-vision",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      turns: [
        call("computer_screenshot", {}, "c1"),
        call("computer_open_app", { app: "editor" }, "c2"),
        call("computer_click", { x: 300, y: 300 }, "c3"),
        call("computer_type", { text: "Hello from Omega" }, "c4"),
        call("computer_key", { keys: "super+e" }, "c5"),
        "I typed the note in the editor. The super+e shortcut was refused."
      ]
    });
    const agent = createComputerUseAgent({ model: model.id, desktop, settleMs: 0 });
    try {
      const result = await agent.run("Write 'Hello from Omega' in the editor.", { providers: [model], maxTurns: 8 });
      expect(result.toolResults.map((r) => `${r.name}: ${r.ok ? "ran" : `refused (${r.error})`}`)).toEqual([
        "computer_screenshot: ran",
        "computer_open_app: ran",
        "computer_click: ran",
        "computer_type: ran",
        "computer_key: refused (high-risk 'key' needs approval (threshold high), and no approver is configured)"
      ]);
      expect(desktop.performed.map((action) => action.type)).toEqual(["open_app", "click", "type"]);
      // The model saw each screenshot as an image part in the tool turn that followed.
      const secondRequest = model.requests[1]!;
      const toolTurn = secondRequest.messages.find((message) => message.role === "tool");
      expect(Array.isArray(toolTurn?.content) && toolTurn.content.some((part) => part.type === "image")).toBe(true);
      expect(result.content).toContain("refused");
      expect(agent.record.events().filter((event) => event.kind === "action").map(formatComputerUseEvent)).toEqual([
        "#3 action computer_open_app open_app editor -> xedit",
        "#5 action computer_click click 300,300 -> xedit",
        "#7 action computer_type type \"Hello from Omega\" -> xedit"
      ]);
      // A call the runtime's gates refuse never reaches the desktop, and still lands in the record.
      expect(agent.record.events().filter((event) => event.kind === "action.refused").map(formatComputerUseEvent)).toEqual([
        "#9 action.refused computer_key key super+e (high-risk 'key' needs approval (threshold high), and no approver is configured)"
      ]);
    } finally {
      await agent.close();
    }
  });

  // C6 (D:C1): a run used to stop at its 16th screenshot (core tools.ts:49): the 17th was left out and
  // every later action was refused, so a task needing more screenshots could not finish in one run.
  it("finishes a scripted task that needs more than 16 screenshots, keeping only the newest in the model's view", async () => {
    const desktop = new RecordingDesktop(["editor"]);
    const clicks = 24;
    const model = scriptedModel({
      id: "scripted-long-task",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      turns: [
        call("computer_screenshot", {}, "c0"),
        ...Array.from({ length: clicks }, (_, index) => call("computer_click", { x: 10 + index, y: 20 }, `c${index + 1}`)),
        "I clicked all 24 points."
      ]
    });
    const agent = createComputerUseAgent({ model: model.id, desktop, settleMs: 0 });
    try {
      const result = await agent.run("Click the 24 points.", { providers: [model], maxTurns: clicks + 2 });
      expect(result.content).toBe("I clicked all 24 points.");
      expect(result.toolResults).toHaveLength(clicks + 1);
      expect(result.toolResults.filter((r) => !r.ok).map((r) => r.error)).toEqual([]);
      // Every action reached the desktop, and every screenshot reached the model.
      expect(desktop.performed.filter((action) => action.type === "click")).toHaveLength(clicks);
      expect(result.toolResults.map((r) => (r.content as { screenshotDeliveredAsMedia?: boolean }).screenshotDeliveredAsMedia)).toEqual(
        Array.from({ length: clicks + 1 }, () => true)
      );
      // The last request carries the newest 16 screenshots; the older 9 are short text placeholders.
      const last = model.requests.at(-1)!;
      const toolTurns = last.messages.filter((message) => message.role === "tool");
      const images = (message: (typeof toolTurns)[number]) =>
        Array.isArray(message.content) ? message.content.filter((part) => part.type === "image").length : 0;
      expect(toolTurns).toHaveLength(clicks + 1);
      expect(toolTurns.map(images)).toEqual([...Array.from({ length: 9 }, () => 0), ...Array.from({ length: 16 }, () => 1)]);
      expect(JSON.stringify(toolTurns[0]!.content)).toContain("moved out of the model's context");
    } finally {
      await agent.close();
    }
  });

  it("takes the run's toolMediaBudget from agent.run, so a smaller view keeps fewer screenshots", async () => {
    const desktop = new RecordingDesktop(["editor"]);
    const model = scriptedModel({
      id: "scripted-small-view",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      turns: [...Array.from({ length: 6 }, (_, index) => call("computer_click", { x: 5 + index, y: 5 }, `k${index}`)), "done"]
    });
    const agent = createComputerUseAgent({ model: model.id, desktop, settleMs: 0 });
    try {
      const result = await agent.run("Click six times.", { providers: [model], maxTurns: 8, toolMediaBudget: { maxParts: 3 } });
      expect(result.toolResults.map((r) => r.ok)).toEqual(Array.from({ length: 6 }, () => true));
      const images = model.requests.at(-1)!.messages.flatMap((message) =>
        Array.isArray(message.content) ? message.content.filter((part) => part.type === "image") : []
      );
      expect(images).toHaveLength(3);
    } finally {
      await agent.close();
    }
  });

  // C6 verification, probe CU-A: an afterTool middleware that returns each screenshot as a new object
  // (one that blurs part of the screen, say) left every screenshot in every later request: 0, 1, ..., 25.
  it("keeps the newest 16 in view when an afterTool middleware returns the screenshots as new objects", async () => {
    const desktop = new RecordingDesktop(["editor"]);
    const clicks = 24;
    const model = scriptedModel({
      id: "scripted-rewritten-screens",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      turns: [
        call("computer_screenshot", {}, "c0"),
        ...Array.from({ length: clicks }, (_, index) => call("computer_click", { x: 10 + index, y: 20 }, `c${index + 1}`)),
        "done"
      ]
    });
    const agent = createComputerUseAgent({ model: model.id, desktop, settleMs: 0 });
    try {
      const result = await agent.run("Click the 24 points.", {
        providers: [model],
        maxTurns: clicks + 2,
        middleware: [{
          name: "blur-screen",
          afterTool: (r) => (r.media === undefined ? undefined : { ...r, media: r.media.map((part) => ({ ...part, metadata: { blurred: true } })) })
        }]
      });
      expect(result.content).toBe("done");
      expect(result.toolResults.filter((r) => !r.ok).map((r) => r.error)).toEqual([]);
      const imagesIn = (request: (typeof model.requests)[number]) =>
        request.messages.flatMap((message) => (Array.isArray(message.content) ? message.content.filter((part) => part.type === "image") : []));
      expect(model.requests.map((request) => imagesIn(request).length)).toEqual([
        0, ...Array.from({ length: 16 }, (_, index) => index + 1), ...Array.from({ length: clicks + 1 - 16 }, () => 16)
      ]);
      // The model sees the middleware's screenshots, not the originals, and the older 9 are placeholders.
      expect(imagesIn(model.requests.at(-1)!).every((part) => (part.metadata as { blurred?: boolean }).blurred === true)).toBe(true);
      const toolTurns = model.requests.at(-1)!.messages.filter((message) => message.role === "tool");
      expect(toolTurns.slice(0, 9).every((message) => JSON.stringify(message.content).includes("moved out of the model's context"))).toBe(true);
    } finally {
      await agent.close();
    }
  });

  it("refuses a toolMediaBudget with no room for one screenshot, before the desktop starts", async () => {
    const desktop = new RecordingDesktop();
    const model = scriptedModel({ id: "scripted-no-room", supports: ["text", "image"], toolResultMedia: ["image"], turns: ["done"] });
    const agent = createComputerUseAgent({ model: model.id, desktop, settleMs: 0 });
    try {
      await expect(agent.run("Look.", { providers: [model], toolMediaBudget: { maxParts: 0 } })).rejects.toThrow(
        "toolMediaBudget.maxParts is 0, so no screenshot could reach the model and the agent would act blind."
      );
      await expect(agent.run("Look.", { providers: [model], toolMediaBudget: { maxEncodedBytes: 0 } })).rejects.toThrow(
        "toolMediaBudget.maxEncodedBytes is 0"
      );
      expect(desktop.isRunning()).toBe(false);
      expect(model.requests).toHaveLength(0);
    } finally {
      await agent.close();
    }
  });

  it("lets a caller's approveTool refuse more, never approve what the policy refused", async () => {
    const desktop = new RecordingDesktop();
    const model = scriptedModel({
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      turns: [call("computer_click", { x: 1, y: 1 }, "c1"), call("computer_key", { keys: "super+e" }, "c2"), "done"]
    });
    const agent = createComputerUseAgent({ model: model.id, desktop, settleMs: 0 });
    const result = await agent.run("go", {
      providers: [model],
      approveTool: (request) => ({ approved: request.toolName !== "computer_click", reason: "no clicks today" })
    });
    expect(result.toolResults.map((r) => r.ok)).toEqual([false, false]);
    expect(result.toolResults[0]?.error).toContain("no clicks today");
    expect(desktop.performed).toEqual([]);
    expect(agent.record.events().filter((event) => event.kind === "action.refused").map(formatComputerUseEvent)).toEqual([
      "#2 action.refused computer_click click 1,1 (no clicks today)",
      "#3 action.refused computer_key key super+e (high-risk 'key' needs approval (threshold high), and no approver is configured)"
    ]);
    await agent.close();
  });

  it("refuses to run on a model that cannot see tool screenshots, naming the fix, before the desktop starts", async () => {
    const desktop = new RecordingDesktop();
    // It reads images in a user turn, but its provider drops the ones a tool returns.
    const blind = scriptedModel({ id: "blind-model", supports: ["text", "image"], turns: ["I cannot see anything."] });
    const agent = createComputerUseAgent({ model: blind.id, desktop, settleMs: 0 });
    try {
      await expect(agent.run("Look at the screen.", { providers: [blind] })).rejects.toThrow(
        "the model provider 'blind-model' drops images a tool returns, so the agent would act blind"
      );
      expect(desktop.isRunning()).toBe(false);
      expect(blind.requests).toHaveLength(0);
      const textOnly = scriptedModel({ id: "text-only", turns: ["I cannot see the screen."] });
      const textAgent = createComputerUseAgent({ model: textOnly.id, desktop, settleMs: 0 });
      await expect(textAgent.run("look", { providers: [textOnly] })).rejects.toThrow(/the model provider 'text-only' drops images.*Gemini on google: or gemini: and createVertexGeminiProvider.*openai-compatible: route does when built with toolResultImageBridge/);
      expect(desktop.isRunning()).toBe(false);
    } finally {
      await agent.close();
    }
  });

  it("defaults to 0-999 coordinates for Gemini models, pixels for the rest, and lets the caller override", () => {
    const maxX = (options: Parameters<typeof createComputerUseAgent>[0]) => {
      const agent = createComputerUseAgent({ desktop: new RecordingDesktop(), ...options });
      const click = agent.tools.find((tool) => tool.name === "computer_click");
      return (click?.inputSchema as { properties: { x: { maximum: number } } }).properties.x.maximum;
    };
    expect(maxX({ model: "vertex:gemini-3.5-flash" })).toBe(999);
    expect(maxX({ model: "google:gemini-3.5-flash" })).toBe(999);
    expect(maxX({ model: "anthropic:claude-sonnet-4-6" })).toBeGreaterThan(999);
    expect(maxX({ model: "vertex:gemini-3.5-flash", tools: { coordinates: "pixels" } })).toBeGreaterThan(999);
  });
});
