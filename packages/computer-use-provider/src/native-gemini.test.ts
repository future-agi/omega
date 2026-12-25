import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { ComputerUseController } from "./controller.js";
import { geminiComputerUseTool, parseGeminiComputerCall, runGeminiComputerUse, vertexGeminiGenerateContentUrl } from "./native-gemini.js";
import { replay, type RecordedExchange } from "./native.test-support.js";
import { formatComputerUseEvent } from "./session-record.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";

const SCREEN = { width: 1280, height: 800 };
// Recorded from gemini-3.5-flash on Vertex AI against the real desktop (native-gemini.vertex.live.test.ts), images replaced by "<png>".
const RECORDING = JSON.parse(readFileSync(new URL("./fixtures/gemini-vertex-desktop.recording.json", import.meta.url), "utf8")) as RecordedExchange[];
const TASK = "Click inside the terminal window, type exactly `echo omega-native > /home/omega/native.txt` and press Enter. Then say you are done.";
const headers = async () => ({ authorization: "Bearer test-token" });

describe("parseGeminiComputerCall", () => {
  it("maps Gemini's desktop actions on the 0-999 grid to actions in pixels", () => {
    expect(parseGeminiComputerCall("click", { x: 500, y: 500, intent: "centre" }, SCREEN)).toEqual([{ type: "click", x: 640, y: 400, button: "left", clicks: 1 }]);
    expect(parseGeminiComputerCall("triple_click", { x: 0, y: 999 }, SCREEN)).toEqual([{ type: "click", x: 0, y: 799, button: "left", clicks: 3 }]);
    expect(parseGeminiComputerCall("right_click", { x: 100, y: 100 }, SCREEN)[0]).toMatchObject({ button: "right", x: 128, y: 80 });
    expect(parseGeminiComputerCall("type", { text: "ls", press_enter: true }, SCREEN)).toEqual([{ type: "type", text: "ls" }, { type: "key", keys: "Return" }]);
    expect(parseGeminiComputerCall("hotkey", { keys: ["Control", "S"] }, SCREEN)).toEqual([{ type: "key", keys: "Control+s" }]);
    expect(parseGeminiComputerCall("scroll", { x: 500, y: 500, direction: "down" }, SCREEN)).toEqual([{ type: "scroll", x: 640, y: 400, direction: "down", amount: 3 }]);
    expect(parseGeminiComputerCall("drag_and_drop", { start_x: 0, start_y: 0, end_x: 500, end_y: 500 }, SCREEN)[0]).toMatchObject({ from: { x: 0, y: 0 }, to: { x: 640, y: 400 } });
    expect(parseGeminiComputerCall("wait", { seconds: 2 }, SCREEN)).toEqual([{ type: "wait", ms: 2000 }]);
    expect(parseGeminiComputerCall("take_screenshot", {}, SCREEN)).toEqual([{ type: "screenshot" }]);
  });

  it("refuses an action it cannot carry out and a coordinate off the grid", () => {
    expect(() => parseGeminiComputerCall("mouse_down", { x: 1, y: 1 }, SCREEN)).toThrow("'mouse_down' is not an action this desktop carries out");
    expect(() => parseGeminiComputerCall("click", { x: 1000, y: 1 }, SCREEN)).toThrow("x must be a number from 0 to 999");
  });
});

describe("runGeminiComputerUse", () => {
  it("sends no screenshot to another machine in local-only mode", async () => {
    vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
    const send = vi.fn();
    const controller = new ComputerUseController({ desktop: new RecordingDesktop(), settleMs: 0 });
    try {
      await expect(runGeminiComputerUse({ controller, model: "m", url: "https://gemini.example", headers: async () => ({}), task: "t", fetch: send as never })).rejects.toThrow(/OMEGA_LOCAL_ONLY/u);
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("replays a recorded Vertex AI run: the same requests, the actions through the controller", async () => {
    const desktop = new RecordingDesktop(["terminal"]);
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = replay(RECORDING);
    const url = vertexGeminiGenerateContentUrl({ project: "test-project", model: "gemini-3.5-flash" });
    const result = await runGeminiComputerUse({ controller, url, headers, task: TASK, fetch: wire.fetch });
    expect(wire.sent.map((request) => request.body)).toEqual(RECORDING.map((exchange) => exchange.request));
    expect(wire.sent[0]!.url).toBe("https://aiplatform.googleapis.com/v1/projects/test-project/locations/global/publishers/google/models/gemini-3.5-flash:generateContent");
    expect(wire.sent[0]!.headers.authorization).toBe("Bearer test-token");
    expect((wire.sent[0]!.body as { tools: unknown[] }).tools).toEqual([geminiComputerUseTool()]);
    expect(desktop.performed).toEqual([
      { type: "click", x: 256, y: 160, button: "left", clicks: 1 },
      { type: "type", text: "echo omega-native > /home/omega/native.txt" },
      { type: "key", keys: "Return" }
    ]);
    expect(result).toMatchObject({ turns: 3, finished: true });
    expect(result.text).toMatch(/^I have successfully clicked inside the terminal/);
    expect(controller.record.events().filter((event) => event.kind === "action").map(formatComputerUseEvent)).toEqual([
      "#3 action gemini.click click 256,160 -> xedit",
      "#5 action gemini.type type \"echo omega-native > /home/omega/native.t...\" -> xedit",
      "#7 action gemini.type key Return -> xedit"
    ]);
  });

  const confirmationReply = (decision: string) => [{
    request: {},
    status: 200,
    response: { candidates: [{ content: { role: "model", parts: [{ functionCall: { id: "call_1", name: "click", args: { x: 500, y: 500, safety_decision: { decision, explanation: "It submits a form." } } } }] } }] }
  }, { request: {}, status: 200, response: { candidates: [{ content: { role: "model", parts: [{ text: "Submitted." }] } }] } }];

  it("puts a call Gemini wants confirmed to the approver; a refusal ends the run before it runs", async () => {
    const desktop = new RecordingDesktop();
    const asked: string[] = [];
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy: { approve: (request) => { asked.push(`${request.risk}: ${request.reason}`); return false; } } });
    const result = await runGeminiComputerUse({ controller, url: "https://vertex.test", headers, task: "submit", fetch: replay(confirmationReply("require_confirmation")).fetch });
    expect(asked).toEqual(["high: Gemini asks for confirmation: It submits a form."]);
    expect(desktop.performed).toEqual([]);
    expect(result.finished).toBe(false);
    expect(controller.record.events().map((event) => event.kind)).toContain("action.refused");
  });

  it("acknowledges the confirmation to Gemini when the approver says yes, and asks only once", async () => {
    const desktop = new RecordingDesktop();
    let asked = 0;
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy: { approvalThreshold: "medium", approve: () => { asked += 1; return true; } } });
    const wire = replay(confirmationReply("require_confirmation"));
    const result = await runGeminiComputerUse({ controller, url: "https://vertex.test", headers, task: "submit", fetch: wire.fetch });
    expect(asked).toBe(1);
    expect(desktop.performed).toEqual([{ type: "click", x: 640, y: 400, button: "left", clicks: 1 }]);
    const answer = (wire.sent[1]!.body as { contents: { parts: { functionResponse?: Record<string, unknown> }[] }[] }).contents.at(-1)!.parts[0]!.functionResponse!;
    expect(answer).toMatchObject({ id: "call_1", name: "click", response: { status: "ok", safety_acknowledgement: "true" }, parts: [{ inlineData: { mimeType: "image/png", data: "<png>" } }] });
    expect(result).toMatchObject({ text: "Submitted.", finished: true });
  });

  it("asks about each action a confirmed call becomes, such as the Return after a typed command", async () => {
    const typed = [{
      request: {},
      status: 200,
      response: { candidates: [{ content: { role: "model", parts: [{ functionCall: { id: "call_1", name: "type", args: { text: "rm -rf ~/work", press_enter: true, safety_decision: { decision: "require_confirmation", explanation: "It runs a command." } } } }] } }] }
    }, { request: {}, status: 200, response: { candidates: [{ content: { role: "model", parts: [{ text: "Done." }] } }] } }];
    const run = async (approve: (request: { action: { type: string } }) => boolean) => {
      const desktop = new RecordingDesktop();
      const asked: string[] = [];
      const controller = new ComputerUseController({
        desktop,
        settleMs: 0,
        policy: { approvalThreshold: "medium", approve: (request) => { asked.push(`${request.action.type}: ${request.reason}`); return approve(request); } }
      });
      const wire = replay(typed);
      const result = await runGeminiComputerUse({ controller, url: "https://vertex.test", headers, task: "clean up", fetch: wire.fetch });
      return { desktop, asked, wire, result };
    };
    const declined = await run((request) => request.action.type === "type");
    expect(declined.asked).toEqual([
      "type: Gemini asks for confirmation: It runs a command. (action 1 of 2)",
      "key: Gemini asks for confirmation: It runs a command. (action 2 of 2)"
    ]);
    expect(declined.desktop.performed).toEqual([]);
    expect(declined.result.finished).toBe(false);

    const approved = await run(() => true);
    expect(approved.asked).toHaveLength(2);
    expect(approved.desktop.performed).toEqual([{ type: "type", text: "rm -rf ~/work" }, { type: "key", keys: "Return" }]);
    const answer = (approved.wire.sent[1]!.body as { contents: { parts: { functionResponse?: Record<string, unknown> }[] }[] }).contents.at(-1)!.parts[0]!.functionResponse!;
    expect(answer).toMatchObject({ id: "call_1", name: "type", response: { status: "ok", safety_acknowledgement: "true" } });
  });
});
