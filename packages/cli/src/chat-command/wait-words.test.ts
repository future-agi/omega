import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TraceEvent } from "@omega/core";
import type { ChatToolCallRecord } from "../chat/types.js";
import { createWaitWords } from "./wait-words.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const calls = (...list: readonly [string, Record<string, string | number>][]) =>
  list.map(([id, args]) => ({ id, name: "shell", argumentKeys: [], arguments: args }));
function start(records: readonly ChatToolCallRecord[] = []) {
  const said: string[] = [];
  const words = createWaitWords(
    (line) => said.push(line),
    () => records,
  );
  const event = (kind: string, data: Record<string, unknown> = {}, runId = "r"): void =>
    words.trace({ kind, runId, data } as unknown as TraceEvent);
  const ask = (runId = "r"): void =>
    event("model.requested", { model: "m", serverAddress: "10.0.0.5", serverPort: 8000 }, runId);
  return { said, words, event, ask };
}
const MINUTE = 60_000;

it("says after a minute, then every two, that the model is silent", () => {
  const { said, words, ask } = start();
  ask();
  vi.advanceTimersByTime(MINUTE);
  expect(said).toEqual([]);
  vi.advanceTimersByTime(5.5 * MINUTE);
  expect(said).toEqual([
    "Still waiting for the model at 10.0.0.5:8000, 1 minute.\n",
    "Still waiting for the model at 10.0.0.5:8000, 3 minutes.\n",
    "Still waiting for the model at 10.0.0.5:8000, 5 minutes.\n",
  ]);
  words.stop();
  vi.advanceTimersByTime(60 * MINUTE);
  expect(said).toHaveLength(3);
  expect(vi.getTimerCount()).toBe(0);
});

it("names the command, its limit, and the model again after it", () => {
  const { said, event, ask } = start(
    calls(["a", { command: "npm run dev\n", timeoutMs: 600_000 }]),
  );
  ask();
  event("model.responded");
  event("tool.started", { name: "shell", callId: "a" });
  vi.advanceTimersByTime(4 * MINUTE);
  event("tool.finished", { name: "shell", callId: "a" });
  ask();
  vi.advanceTimersByTime(1.5 * MINUTE);
  expect(said).toEqual([
    "Still waiting for the command `npm run dev`, 1 minute. It is stopped after 10 minutes.\n",
    "Still waiting for the command `npm run dev`, 3 minutes. It is stopped after 10 minutes.\n",
    "Still waiting for the model at 10.0.0.5:8000, 1 minute.\n",
  ]);
});

it("says nothing in a turn of many short steps, and nothing about the requests of a helper", () => {
  const { said, event, ask } = start();
  for (let step = 0; step < 20; step += 1) {
    ask();
    vi.advanceTimersByTime(0.8 * MINUTE);
    event("model.responded");
    event("tool.started", { name: "shell", callId: `${step}` });
    vi.advanceTimersByTime(0.9 * MINUTE);
    event("tool.finished", { name: "shell", callId: `${step}` });
  }
  expect(said).toEqual([]);
  event("tool.started", { name: "task", callId: "t" });
  ask("helper");
  event("model.responded", {}, "helper");
  vi.advanceTimersByTime(1.5 * MINUTE);
  expect(said).toEqual(["Still waiting for the tool task, 1 minute.\n"]);
});

it("keeps to the longest of several commands", () => {
  const { said, event, ask } = start(
    calls(["a", { command: "sleep 500" }], ["b", { command: "ls" }]),
  );
  ask();
  event("model.responded");
  event("tool.started", { name: "shell", callId: "a" });
  vi.advanceTimersByTime(0.5 * MINUTE);
  event("tool.started", { name: "shell", callId: "b" });
  event("tool.finished", { name: "shell", callId: "b" });
  vi.advanceTimersByTime(MINUTE);
  expect(said).toEqual(["Still waiting for the command `sleep 500`, 1 minute.\n"]);
});

it("tells a long answer from silence, and is quiet while a person reads it", () => {
  const { said, words, ask } = start();
  ask();
  for (let second = 0; second < 90; second += 1) {
    words.heard(false);
    vi.advanceTimersByTime(1_000);
  }
  expect(said).toEqual(["Still receiving the answer of the model at 10.0.0.5:8000, 1 minute.\n"]);
  for (let second = 0; second < 300; second += 1) {
    words.heard(true);
    vi.advanceTimersByTime(1_000);
  }
  expect(said).toHaveLength(1);
  vi.advanceTimersByTime(1.5 * MINUTE);
  expect(said[1]).toBe("Still waiting for the model at 10.0.0.5:8000, 1 minute.\n");
});

it.each([
  [0, "It has no time limit."],
  [90_000, "It is stopped after 90 s."],
  [600_000, "It is stopped after 10 minutes."],
])("names a limit of %i ms as it is: %s", (timeoutMs, words) => {
  const { said, event, ask } = start(calls(["a", { command: "make", timeoutMs }]));
  ask();
  event("tool.started", { name: "shell", callId: "a" });
  vi.advanceTimersByTime(1.2 * MINUTE);
  expect(said).toEqual([`Still waiting for the command \`make\`, 1 minute. ${words}\n`]);
});

it("shows a command as one short line without its keys", () => {
  const madeUp = ["sk", "1234567890", "abcdefghij"].join("-");
  vi.stubEnv("SHOP_API_KEY", madeUp);
  const long = `curl -H "x: ${madeUp}" \u001b[31m${"a".repeat(200)}\nrm x`;
  const { said, event, ask } = start(calls(["a", { command: long }]));
  ask();
  event("tool.started", { name: "shell", callId: "a" });
  vi.advanceTimersByTime(1.5 * MINUTE);
  vi.unstubAllEnvs();
  expect(said).toHaveLength(1);
  expect(said[0]).not.toMatch(/1234567890|\u001b|rm x/u);
  expect(said[0]).toMatch(/^Still waiting for the command `curl -H [^\n]{1,90}…`, 1 minute\.\n$/u);
});
