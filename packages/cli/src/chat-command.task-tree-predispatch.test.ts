import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "./chat-command.js";
import * as memberBridge from "./chat-command/member-tool-bridge.js";
import * as slashComposition from "./chat/slash-command-composition.js";
import type { ChatTaskPlan } from "./chat/task-tree-tool.js";

const COMMAND = "/task-tree run Inspect the fixture";
const PLAN: ChatTaskPlan = {
  mode: "tree", rationale: "Inspect first", nodes: [{
    id: "inspect", title: "Inspect fixture", objective: "Read the fixture", role: "researcher",
    lane: "researcher", dependsOn: [], successCriteria: ["Read"], expectedEvidence: ["Summary"],
  }],
};
const PLAN_TEXT = "\n  plan: 1 step\n    inspect  researcher  Inspect fixture\n";
const makeBridge = memberBridge.createChatCommandMemberToolBridge;
const makeComposition = slashComposition.createChatSlashComposition;
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function directDispatch(options: { json?: boolean; command?: string; failure?: Error; priorSink?: boolean } = {}) {
  const command = options.command ?? COMMAND;
  const root = mkdtempSync(path.join(tmpdir(), "omega-tree-predispatch-"));
  roots.push(root);
  const output: string[] = [];
  const previousOutput: string[] = [];
  const events: string[] = [];
  let bridge: memberBridge.ChatCommandMemberToolBridge | undefined;
  let stopPrevious: (() => void) | undefined;
  const beginTurn = vi.fn();
  vi.spyOn(memberBridge, "createChatCommandMemberToolBridge").mockImplementation(() => {
    bridge = makeBridge();
    if (options.priorSink) {
      stopPrevious = bridge.beginTurn({
        controller: new AbortController(), json: false, verboseTools: false,
        io: { stdout: { write: (text: string) => (previousOutput.push(text), true) } },
        activity: { start: vi.fn(), stop: vi.fn(), set: vi.fn(), refresh: vi.fn() },
      }).stop;
    }
    const original = bridge.beginTurn;
    vi.spyOn(bridge, "beginTurn").mockImplementation((input) => {
      beginTurn(input);
      return original(input);
    });
    return bridge;
  });
  vi.spyOn(slashComposition, "createChatSlashComposition").mockImplementation((input) => {
    const composition = makeComposition(input);
    const dispatch = composition.registry.dispatch.bind(composition.registry);
    vi.spyOn(composition.registry, "dispatch").mockImplementation(async (line, context) => {
      if (line !== command) return dispatch(line, context);
      // Deterministic tool-boundary fixture: the real direct-dispatch loop and real bridge run,
      // but no model, lane, subprocess or network is needed to report a planned tree.
      events.push("dispatch");
      bridge!.onTaskTreePlan(PLAN);
      events.push("lanes may start");
      await Promise.resolve();
      if (options.failure !== undefined) throw options.failure;
      return true;
    });
    return composition;
  });
  const generate = vi.fn(async () => ({ content: "No model turn expected" }));
  const provider: ModelProvider = { id: "fixture-predispatch", supports: ["text"], generate };
  const result = await chatCommand([
    ...(options.json ? ["--json"] : []), "--dangerously-allow-all-tools", "--model", provider.id,
    "--session", "predispatch",
  ], {
    stdout: { write: (text: string) => {
      output.push(text);
      if (text === PLAN_TEXT) events.push("plan printed");
      return true;
    } },
    stdin: (async function* () { yield command; yield "/exit"; })(),
    isTty: false, color: false, workspace: root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: path.join(root, "home"),
      OMEGA_HOME: path.join(root, "omega"), OMEGA_BRAIN_DIR: path.join(root, "brain"),
      OMEGA_NO_UPDATE_CHECK: "1",
    },
    memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(), provider,
  }).then((code) => ({ code, error: undefined }), (error: unknown) => ({ code: undefined, error }));
  return { ...result, bridge: bridge!, stopPrevious, beginTurn, generate, output, previousOutput, events };
}

describe("line-mode direct slash task-tree predispatch observer", () => {
  it("prints the plan before dispatch continues, without starting a model turn", async () => {
    const result = await directDispatch();
    expect(result.error).toBeUndefined();
    expect(result.code).toBe(0);
    // RC1 reaches dispatch and continues, but omits 'plan printed': a behavioral red assertion.
    expect(result.events).toEqual(["dispatch", "plan printed", "lanes may start"]);
    expect(result.beginTurn).not.toHaveBeenCalled();
    expect(result.generate).not.toHaveBeenCalled();
    const previousLength = result.output.length;
    result.bridge.onTaskTreePlan(PLAN);
    expect(result.output).toHaveLength(previousLength); // No observer leaks beyond direct dispatch.
  }, 60_000);

  it("keeps JSON mode free of the human-readable plan", async () => {
    const result = await directDispatch({ json: true });
    expect(result.error).toBeUndefined();
    expect(result.code).toBe(0);
    expect(result.events).toEqual(["dispatch", "lanes may start"]);
    expect(result.output.join("")).not.toContain(PLAN_TEXT);
    expect(result.beginTurn).not.toHaveBeenCalled();
  }, 60_000);

  for (const token of ["/task-tree", "/tree"]) {
    it(`respects ${token} run --json without session-wide JSON mode`, async () => {
      const result = await directDispatch({ command: `${token} run --json Inspect the fixture` });
      expect(result.error).toBeUndefined();
      expect(result.code).toBe(0);
      expect(result.events).toEqual(["dispatch", "lanes may start"]);
      expect(result.output.join("")).not.toContain(PLAN_TEXT);
      expect(result.beginTurn).not.toHaveBeenCalled();
    }, 60_000);
  }

  for (const throws of [false, true]) {
    it(`restores the previous binding when dispatch ${throws ? "throws" : "returns"}`, async () => {
      const failure = throws ? new Error("fixture dispatch failed") : undefined;
      const result = await directDispatch({ priorSink: true, ...(failure ? { failure } : {}) });
      try {
        expect(result.error).toBe(failure);
        expect(result.events).toEqual(["dispatch", "plan printed", "lanes may start"]);
        expect(result.previousOutput).toEqual([]);
        const previousLength = result.output.length;
        result.bridge.onTaskTreePlan(PLAN);
        expect(result.previousOutput).toEqual([PLAN_TEXT]);
        expect(result.output).toHaveLength(previousLength);
        expect(result.beginTurn).not.toHaveBeenCalled();
      } finally {
        result.stopPrevious?.();
      }
    }, 60_000);
  }
});
