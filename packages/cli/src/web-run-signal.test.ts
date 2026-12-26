import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";
import type { WebTurnView } from "./web-conversations.js";

/** One check of an answer: it waits until it is told what to say, or to stop. */
interface Check {
  isStopped: boolean;
  readonly passes: () => void;
}

/** A model that writes a file and answers; each answer is checked. */
class Checked implements ModelProvider {
  readonly id = "checked-fixture";
  readonly supports = ["text"] as const;
  readonly checks: Check[] = [];
  #files = 0;
  async generate(request: ModelRequest): Promise<ModelResponse> {
    // Rows of the runtime itself can follow the result of a tool.
    const last = [...request.messages].reverse().find(({ role }) => role !== "system");
    if (JSON.stringify(last?.content).includes("VERDICT:"))
      return new Promise((done, fail) => {
        const check = { isStopped: false, passes: () => done({ content: "VERDICT: CORRECT" }) };
        this.checks.push(check);
        request.signal?.addEventListener("abort", () => {
          check.isStopped = true;
          fail(new Error("the call was ended"));
        });
      });
    if (last?.role === "tool") return { content: "The function is done." };
    this.#files += 1;
    const file = { path: `add${String(this.#files)}.js`, content: "exports.add = 1;\n" };
    return { content: "", toolCalls: [{ id: "c1", name: "file_write", arguments: file }] };
  }
}

const MESSAGE = "write a function add(a, b) in a new file and make sure that it is right";
const ID = "web-0123456789abcdef";
let root: string;
let handle: WebChatServerHandle;
let model: Checked;
beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "omega-web-run-signal-"));
  vi.stubEnv("OMEGA_HOME", path.join(root, "home"));
  vi.stubEnv("OMEGA_CHAT_VERIFY_RETRIES", "1"); // each answer is checked
  const trust = { workspaceRoot: root, decision: "trusted", sessionId: "test" } as const;
  recordDirectoryTrustDecision({ ...trust, env: process.env });
  model = new Checked();
  handle = await createWebChatServer({
    provider: model,
    workspace: root,
    toolSelection: "file_write",
    env: process.env,
  });
});
afterEach(async () => {
  for (const check of model.checks) check.passes();
  await handle.close();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const post = (address: string, body: object, signal?: AbortSignal) =>
  fetch(`${handle.url}${address}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: handle.cookie },
    body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  });
const say = async (message: string) =>
  expect((await post("/api/conversation", { id: ID, message })).status).toBe(202);
const until = (isSo: () => boolean, what: string) =>
  vi.waitFor(() => expect(isSo(), what).toBe(true), { timeout: 20_000, interval: 20 });
const checksBegun = (count: number) =>
  until(() => model.checks.length === count, `check ${String(count)} has begun`);

/** One tab: the turns as the server told them so far. */
async function openTab() {
  const turns: WebTurnView[] = [];
  let isOpen = false;
  const leave = new AbortController();
  const { body } = await fetch(`${handle.url}/api/conversation?id=${ID}`, {
    headers: { cookie: handle.cookie },
    signal: leave.signal,
  });
  const read = async (): Promise<void> => {
    const reader = body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      const frames = (text + decoder.decode(part.value, { stream: true })).split("\n\n");
      text = frames.pop()!;
      for (const frame of frames.filter((one) => one.startsWith("data: "))) {
        const told = JSON.parse(frame.slice(6));
        if (told.turns !== undefined) turns.splice(0, turns.length, ...told.turns);
        else if (told.turn !== undefined) turns[told.at] = told.turn;
        else turns[told.at]!.answer += told.delta;
        isOpen = true;
      }
    }
  };
  void read().catch(() => undefined); // the tab was closed
  await until(() => isOpen, "the tab shows the chat");
  return { turns, close: () => leave.abort() };
}

it("Stop while the answer is checked ends the check, says once that it was not checked, and the next message works", async () => {
  const tab = await openTab();
  await say(MESSAGE);
  await checksBegun(1);
  await until(() => tab.turns[0]?.isChecking === true, "the tab says that it is checked");
  const before = tab.turns[0]!.answer;
  expect((await post("/api/conversation/stop", { id: ID })).status).toBe(202);
  await until(() => tab.turns[0]?.state === "stopped", "the turn has stopped");
  expect(model.checks.map(({ isStopped }) => isStopped)).toEqual([true]);
  expect(tab.turns[0]).toMatchObject({
    answer: before,
    notes: ["You stopped this answer before it was checked."],
  });
  expect(tab.turns[0]).not.toHaveProperty("isChecking");
  expect((await openTab()).turns).toEqual(tab.turns);
  await say(MESSAGE);
  await checksBegun(2);
  model.checks[1]!.passes();
  await until(() => tab.turns[1]?.state === "done", "the next message has its answer");
  expect(tab.turns[1]).toMatchObject({ answer: "The function is done.", notes: [] });
  expect(readdirSync(root).filter((name) => name.endsWith(".js"))).toHaveLength(2);
}, 60_000);

it("two tabs on one chat: closing one, or a script that has gone away, ends nothing for the other", async () => {
  const closed = await openTab();
  const open = await openTab();
  await say(MESSAGE);
  await checksBegun(1);
  // The script names the same chat; its run is its own all the same.
  const script = new AbortController();
  const answer = post("/api/chat", { message: MESSAGE, sessionId: ID }, script.signal);
  await checksBegun(2);
  closed.close();
  script.abort();
  await answer.catch(() => undefined);
  await until(() => model.checks[1]!.isStopped, "the check for the script has ended");
  await new Promise((done) => setTimeout(done, 300));
  expect(model.checks[0]!.isStopped).toBe(false);
  expect(open.turns[0]).toMatchObject({ state: "running", isChecking: true });
  model.checks[0]!.passes();
  await until(() => open.turns[0]?.state === "done", "the other tab has the answer");
  expect(open.turns[0]).toMatchObject({ answer: "The function is done.", notes: [] });
}, 60_000);

it.each(["/api/chat", "/api/chat/stream"])(
  "%s: of two callers in one session, the one that goes away ends only its own check",
  async (address) => {
    const gone = new AbortController();
    const left = post(address, { message: MESSAGE, sessionId: "s1" }, gone.signal)
      .then((response) => response.text())
      .catch(() => "gone");
    await checksBegun(1);
    const other = post(address, { message: MESSAGE, sessionId: "s1" });
    await checksBegun(2);
    gone.abort();
    expect(await left).toBe("gone");
    await until(() => model.checks[0]!.isStopped, "the check of the caller that is gone has ended");
    await new Promise((done) => setTimeout(done, 300));
    expect(model.checks[1]!.isStopped).toBe(false);
    model.checks[1]!.passes();
    const response = await other;
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("The function is done.");
  },
  60_000,
);
