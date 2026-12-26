// @vitest-environment jsdom
// The words of a LangGraph answer while they are written: by model call, in order, and nothing of another stream.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioModeFrame } from "@omega/studio-protocol/client";
import { StreamedWords, withWords, type WordsByCall } from "./StreamedWords.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
interface Reading {
  readonly runId: string;
  readonly modes: readonly string[];
  readonly signal: AbortSignal;
  readonly onFrame: (frame: { event: string; data: string }) => void;
}
const held = vi.hoisted(() => ({ reads: [] as unknown[], ready: true }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const connection = {
    report: vi.fn(),
    api: {
      streamRunModes: (runId: string, modes: readonly string[], options: object) => {
        held.reads.push({ runId, modes, ...options });
        return { done: new Promise(() => undefined) };
      },
    },
  };
  return {
    useOptionalConnection: () => ({
      connection,
      epoch: 0,
      gate: { kind: held.ready ? "ready" : "offline" },
    }),
  };
});

const frame = (data: unknown, mode = "messages"): StudioModeFrame =>
  ({ mode, runId: "run_1", seq: 1, ns: [], data }) as StudioModeFrame;
let root: Root, host: HTMLElement;
beforeEach(() => {
  held.reads = [];
  held.ready = true;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("the words of an answer while they are written", () => {
  it("are joined for each model call; a withdrawn draft goes, and anything else changes nothing", () => {
    const pieces = [
      frame({ callId: "a", text: "Turn " }),
      frame({ callId: "b", text: "Call" }),
      frame({ callId: "a", text: "off the water." }),
      frame({ callId: "a", text: null }),
      frame({ callId: 7, text: 7 }),
      frame({ text: "x" }, "ui"),
      frame(null),
    ];
    const words = pieces.reduce<WordsByCall>(withWords, new Map());
    expect([...words]).toEqual([
      ["a", "Turn off the water."],
      ["b", "Call"],
    ]);
    expect([...withWords(words, frame({ callId: "a", text: null, retracted: true }))]).toEqual([
      ["b", "Call"],
    ]);
    expect(withWords(words, frame({ callId: "c", retracted: true }))).toBe(words);
  });

  it("stand in the place of the waiting line from the first one on, and the reading ends with the turn", () => {
    act(() => root.render(<StreamedWords runId="run_1" waiting={<p>Working on it…</p>} />));
    const read = held.reads[0] as Reading;
    expect([read.runId, read.modes]).toEqual(["run_1", ["messages"]]);
    expect(host.textContent).toBe("Working on it…");
    act(() => {
      for (const text of ["Turn ", "**off** the water."])
        read.onFrame({ event: "messages", data: JSON.stringify(frame({ callId: "a", text })) });
      read.onFrame({ event: "messages", data: "{" });
      read.onFrame({ event: "ui", data: JSON.stringify(frame({ callId: "a", text: "no" })) });
    });
    expect(host.textContent!.trim()).toBe("Turn off the water.");
    expect(host.querySelectorAll('[data-testid="chat-streamed"]')).toHaveLength(1);
    act(() => root.render(<StreamedWords runId="run_2" waiting={<p>Working on it…</p>} />));
    expect(read.signal.aborted).toBe(true);
    expect(host.textContent).toBe("Working on it…");
    expect(held.reads).toHaveLength(2);
  });

  it("are not asked for while the page is away from omega dev", () => {
    held.ready = false;
    act(() => root.render(<StreamedWords runId="run_1" waiting={<p>Working on it…</p>} />));
    expect(held.reads).toEqual([]);
    expect(host.textContent).toBe("Working on it…");
  });
});
