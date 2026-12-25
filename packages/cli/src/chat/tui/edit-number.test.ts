// The transcript numbers the messages a person can edit, also those a schedule or a plan sent. The controller has to load
// the one that was chosen. Real controller, real session store, the transcript's own numbers.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { currentLiveChatSessionRef } from "../session-switch.js";
import { createLiveTuiController } from "./live-controller.js";
import { buildTranscriptEntries } from "./transcript-source.js";
import type { TuiEventHandlers, TuiMessage } from "./types.js";

class Model implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private respond(request: ModelRequest): ModelResponse {
    return {
      content: request.agent.id.includes("skeptic") ? "VERDICT: CORRECT" : "an answer",
    };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

let parent: string;
let workspace: string;
beforeEach(() => {
  parent = mkdtempSync(path.join(tmpdir(), "edit-number-"));
  workspace = path.join(parent, "ws");
  mkdirSync(workspace);
  vi.stubEnv("HOME", parent);
  vi.stubEnv("OMEGA_HOME", parent);
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(parent, "brain"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(parent, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

async function open(args: readonly string[] = []) {
  const live = createLiveTuiController({
    io: { provider: new Model(), memory: new InMemoryMemoryStore(), workspace },
    args: [
      "--model",
      "fixture",
      "--no-society-auto",
      "--no-learning",
      "--max-retries",
      "0",
      ...args,
    ],
    workspaceRoot: workspace,
  });
  let settled = 0;
  /** What App.tsx keeps as `state.messages`: its own echo of a sent line, and what the controller tells it. */
  let screen: TuiMessage[] = [];
  const events: TuiEventHandlers = {
    onMessage: (message) => {
      screen.push(message);
    },
    onTranscriptLoad: (messages) => {
      screen = [...messages];
    },
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (next) => {
      if (next.busy === false && next.settledTurn === true) settled += 1;
    },
    onApproval: (request) => {
      live.resolveApproval(request.id, "deny");
    },
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  } as TuiEventHandlers;
  await live.start(events);
  live.setWorkflowMode?.("direct");
  const send = (text: string) => {
    screen.push({ role: "user", text } as TuiMessage); // App.tsx: dispatch({ type: "localEcho", text })
    live.submit(text);
  };
  live.onScheduledFire?.((prompt) => send(prompt));
  const wait = async (act: () => void | Promise<void>) => {
    const before = settled;
    await act();
    await vi.waitFor(() => expect(settled).toBeGreaterThan(before), { timeout: 20_000 });
  };
  const pager = async () => {
    const ref = currentLiveChatSessionRef()!;
    // The last answer is saved a moment after the turn has settled; before that the pager pairs the rows one off.
    const newest = screen.filter((message) => message.role === "user").at(-1)!.text;
    let record = await live.loadSessionTranscript!(ref.sessionId);
    await vi.waitFor(
      async () => {
        record = await live.loadSessionTranscript!(ref.sessionId);
        expect(record?.filter((message) => message.role === "user").at(-1)?.text).toBe(newest);
        expect(record?.at(-1)?.role).toBe("assistant");
      },
      { timeout: 20_000 },
    );
    return buildTranscriptEntries(screen, record).entries.filter(
      (entry) => entry.turn !== undefined,
    );
  };
  return { live, send, wait, pager, sessionId: () => currentLiveChatSessionRef()!.sessionId };
}

it("after a schedule fired, the pager's message is the one that is loaded", async () => {
  const w = await open();
  try {
    await w.wait(() => w.send("plant apples"));
    await w.live.scheduleTask!({
      prompt: "look at the pond",
      trigger: { kind: "event", event: "later" },
    });
    await w.wait(() => w.live.fireSchedulerEvent!("later") as never);
    await w.wait(() => w.send("plant pears"));
    await w.wait(() => w.send("plant plums"));
    const shown = await w.pager();
    const pears = shown.find((entry) => entry.rawText === "plant pears")!;
    const got = await w.live.editTranscriptTurn!(pears.turn!);
    expect(got).toEqual({ ok: true, text: "plant pears" });
  } finally {
    await (w.live.shutdown?.() ?? Promise.resolve(w.live.stop()));
  }
}, 90_000);

it("the last message after a schedule fired can be edited", async () => {
  const w = await open();
  try {
    await w.wait(() => w.send("plant apples"));
    await w.live.scheduleTask!({
      prompt: "look at the pond",
      trigger: { kind: "event", event: "later" },
    });
    await w.wait(() => w.live.fireSchedulerEvent!("later") as never);
    await w.wait(() => w.send("plant pears"));
    const shown = await w.pager();
    const pears = shown.find((entry) => entry.rawText === "plant pears")!;
    const got = await w.live.editTranscriptTurn!(pears.turn!);
    expect(got).toEqual({ ok: true, text: "plant pears" });
  } finally {
    await (w.live.shutdown?.() ?? Promise.resolve(w.live.stop()));
  }
}, 90_000);

it("the same in a chat that is opened again after a plan step", async () => {
  const first = await open();
  let id: string;
  try {
    await first.wait(() => first.send("plant apples"));
    await first.wait(() => first.send("[plan step 1] dig the bed"));
    await first.wait(() => first.send("plant pears"));
    await first.wait(() => first.send("plant plums"));
    id = first.sessionId();
  } finally {
    await (first.live.shutdown?.() ?? Promise.resolve(first.live.stop()));
  }
  const w = await open(["--session", id]);
  try {
    await w.wait(() => w.send("plant cherries"));
    const shown = await w.pager();
    const pears = shown.find((entry) => entry.rawText === "plant pears")!;
    const got = await w.live.editTranscriptTurn!(pears.turn!);
    expect(got).toEqual({ ok: true, text: "plant pears" });
  } finally {
    await (w.live.shutdown?.() ?? Promise.resolve(w.live.stop()));
  }
}, 90_000);
