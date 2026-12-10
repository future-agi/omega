// A thread of an Omega agent entry read through the LangGraph wire keeps every turn, as LangGraph's add_messages does: after two
// runs the state holds both user turns and both answers in order, each id once. Keyless echo model, loopback only.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
type Message = { type: string; content: string; id: string };

describe("thread state of an agent entry across runs", () => {
  let handle: AgentServerHandle | undefined;
  let root = "";
  const token = mintServeToken();
  const call = async (method: string, route: string, body?: unknown): Promise<any> => {
    const response = await fetch(`${handle!.url}${route}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await response.text();
    expect(response.status, text).toBeLessThan(300);
    return text === "" ? undefined : JSON.parse(text);
  };
  const turn = (thread: string, content: string) => call("POST", `/threads/${thread}/runs/wait`, { assistant_id: "echoer", input: { messages: [{ role: "user", content }] } });
  const messagesOf = async (thread: string): Promise<Message[]> => ((await call("GET", `/threads/${thread}/state`)).values.messages as Message[]);

  beforeAll(async () => {
    const parent = path.join(REPO, ".omega", "agent-thread-messages");
    await mkdir(parent, { recursive: true });
    root = await mkdtemp(path.join(parent, "project-"));
    await writeFile(path.join(root, "agent.ts"), [
      'import { agent, createOmega, InMemoryTraceSink } from "@omega/core";',
      'export const echoer = agent({ id: "echoer", name: "Echoer", instructions: "Answer briefly.", model: "echo" });',
      'export const pauser = agent({ id: "pauser", name: "Pauser", instructions: "Answer briefly.", model: "pause" });',
      'const pause = { id: "pause", supports: ["text"], generate: async (request) => { await new Promise((resolve) => setTimeout(resolve, 700)); return { content: "paused answer" }; } };',
      "export const app = createOmega({ providers: [pause], agents: [echoer, pauser], trace: new InMemoryTraceSink() });", ""
    ].join("\n"));
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ name: "thread-messages", entries: [
      { id: "echoer", kind: "agent", module: "./agent.ts", export: "echoer" }, { id: "pauser", kind: "agent", module: "./agent.ts", export: "pauser" }] }));
    handle = await startAgentServer({ projectPath: root, port: 0, token, storePath: path.join(root, "serve.sqlite"), env: { PATH: process.env.PATH ?? "" }, workerExecArgv: [] });
  }, 120_000);

  afterAll(async () => {
    try { await handle?.close(); } finally { if (root !== "") await rm(root, { recursive: true, force: true }); }
  });

  /** A turn as `type:text`, with the echo model's wrapper around the user's text left out of the answer. */
  const brief = (messages: Message[]): string[] => messages.map((message) => (message.type === "human" ? `human:${message.content}` : `ai:${/"content":"([^"]*)"/.exec(message.content)?.[1] ?? message.content}`));

  it("after two runs the state holds both user turns and both answers in order, with distinct ids", async () => {
    const { thread_id: thread } = await call("POST", "/threads", {});
    await turn(thread, "first");
    expect(brief(await messagesOf(thread))).toEqual(["human:first", "ai:first"]);
    await turn(thread, "second");
    const messages = await messagesOf(thread);
    expect(brief(messages)).toEqual(["human:first", "ai:first", "human:second", "ai:second"]);
    expect(new Set(messages.map((message) => message.id)).size).toBe(4);
    await turn(thread, "third");
    expect(brief(await messagesOf(thread))).toEqual(["human:first", "ai:first", "human:second", "ai:second", "human:third", "ai:third"]);
  });

  it("another thread keeps its own conversation", async () => {
    const { thread_id: one } = await call("POST", "/threads", {});
    const { thread_id: two } = await call("POST", "/threads", {});
    await turn(one, "a");
    await turn(two, "b");
    expect(brief(await messagesOf(two))).toEqual(["human:b", "ai:b"]);
  });

  it("update_state with the conversation's own messages leaves it as it is and keeps it so in later turns", async () => {
    const { thread_id: thread } = await call("POST", "/threads", {});
    await turn(thread, "one");
    const before = await messagesOf(thread);
    await call("POST", `/threads/${thread}/state`, { values: { messages: [{ type: "human", content: "one", id: before[0]!.id }] }, as_node: "echoer" });
    expect(await messagesOf(thread)).toEqual(before);
    await turn(thread, "two");
    expect(brief(await messagesOf(thread))).toEqual(["human:one", "ai:one", "human:two", "ai:two"]);
  });

  it("editing a human message by id preserves its place in state, history and the next turn's values stream", async () => {
    const { thread_id: thread } = await call("POST", "/threads", {});
    await turn(thread, "one");
    const route = `/threads/${thread}`;
    const original = await call("GET", `${route}/state`);
    const [human, answer] = original.values.messages as [Message, Message];
    const edit = { ...human, content: "edited" };
    const expected = [edit, answer];
    const { checkpoint } = await call("POST", `${route}/state`, { values: { messages: [edit] }, as_node: "echoer" });
    expect(await messagesOf(thread)).toEqual(expected);

    const response = await fetch(`${handle!.url}${route}/runs/stream`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ assistant_id: "echoer", input: { messages: [{ role: "user", content: "two" }] }, stream_mode: ["values"] })
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const values = [...text.matchAll(/event: values\ndata: (.*)/g)].map(match => JSON.parse(match[1]!) as { messages?: Message[] });
    const final = await messagesOf(thread);
    expect(final.slice(0, 2)).toEqual(expected);
    expect(brief(final)).toEqual(["human:edited", "ai:one", "human:two", "ai:two"]);
    expect(values.at(-1)?.messages).toEqual(final);

    const history = await call("POST", `${route}/history`, { checkpoint });
    expect(history).toMatchObject([{ checkpoint, values: { messages: expected } }]);
    const beforeEdit = await call("GET", `${route}/state/${encodeURIComponent(original.checkpoint.checkpoint_id)}`);
    expect(beforeEdit.values.messages).toEqual([human, answer]);
  });

  it("refuses an exact message edit as the input node without changing the head or creating a run", async () => {
    const { thread_id: thread } = await call("POST", "/threads", {});
    const route = `/threads/${thread}`;
    await turn(thread, "first");
    await turn(thread, "second");
    const before = await call("GET", `${route}/state`);
    const messages = before.values.messages as Message[];
    expect(brief(messages)).toEqual(["human:first", "ai:first", "human:second", "ai:second"]);
    const runs = await call("GET", `${route}/runs`);
    expect(runs).toHaveLength(2);

    const response = await fetch(`${handle!.url}${route}/state`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ values: { messages: [{ ...messages[0]!, content: "edited" }] }, as_node: "input" })
    });
    const text = await response.text();
    expect(response.status, text).toBe(422);
    expect(JSON.parse(text)).toEqual({
      detail: "Cannot edit agent messages at a checkpoint before the agent answered. Call updateState with the message id and type from getState, without asNode or checkpoint."
    });
    expect(await call("GET", `${route}/state`)).toEqual(before);
    expect(await call("GET", `${route}/runs`)).toEqual(runs);

    await turn(thread, "third");
    const after = await messagesOf(thread);
    expect(after.slice(0, 4)).toEqual(messages);
    expect(brief(after)).toEqual(["human:first", "ai:first", "human:second", "ai:second", "human:third", "ai:third"]);
  });

  it("refuses the same projected edit when the input node held plain text", async () => {
    const { thread_id: thread } = await call("POST", "/threads", {});
    const route = `/threads/${thread}`;
    await turn(thread, "first");
    await call("POST", `${route}/runs/wait`, { assistant_id: "echoer", input: "second" });
    const before = await call("GET", `${route}/state`);
    expect(before.values.messages).toHaveLength(4);
    const response = await fetch(`${handle!.url}${route}/state`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ values: { messages: [{ ...before.values.messages[0], content: "edited" }] }, as_node: "input" })
    });
    const text = await response.text();
    expect(response.status, text).toBe(422);
    expect(JSON.parse(text)).toEqual({
      detail: "Cannot edit agent messages at a checkpoint before the agent answered. Call updateState with the message id and type from getState, without asNode or checkpoint."
    });
    expect(await call("GET", `${route}/state`)).toEqual(before);
    expect(await call("GET", `${route}/runs`)).toHaveLength(2);
  });

  it("lets a raw input-node field write carry a non-chat messages array", async () => {
    const { thread_id: thread } = await call("POST", "/threads", {});
    const route = `/threads/${thread}`;
    await turn(thread, "first");
    const { checkpoint } = await call("POST", `${route}/state`, { as_node: "input", values: { messages: [1] } });
    expect(await call("GET", `${route}/state`)).toMatchObject({ checkpoint, values: { nodes: { input: { messages: [1] } } } });
  });

  it("editing a message by id with no as_node creates an interrupted run with final next and preserves both pairs", async () => {
    const { thread_id: thread } = await call("POST", "/threads", {});
    const route = `/threads/${thread}`;
    await turn(thread, "first");
    await turn(thread, "second");
    const [first, ...rest] = await messagesOf(thread);
    const edit = { ...first!, content: "edited" };
    const runsBefore = await call("GET", `${route}/runs`) as Array<{ run_id: string }>;
    expect(runsBefore).toHaveLength(2);

    const { checkpoint } = await call("POST", `${route}/state`, { values: { messages: [edit] } });
    const state = await call("GET", `${route}/state`);
    expect(state).toMatchObject({ checkpoint, next: ["final"] });
    expect(state.values.messages).toEqual([edit, ...rest]);
    const runsAfter = await call("GET", `${route}/runs`) as Array<{ run_id: string }>;
    expect(runsAfter).toHaveLength(3);
    expect(runsAfter.filter((run) => !runsBefore.some(({ run_id }) => run.run_id === run_id)))
      .toMatchObject([{ run_id: state.metadata.run_id, status: "interrupted" }]);

    await turn(thread, "third");
    const after = await messagesOf(thread);
    expect(after.slice(0, 4)).toEqual([edit, ...rest]);
    expect(brief(after)).toEqual(["human:edited", "ai:first", "human:second", "ai:second", "human:third", "ai:third"]);
  });

  it("a run started from the earliest checkpoint reads the turns before that checkpoint and its own, not the thread's later turns", async () => {
    const { thread_id: thread } = await call("POST", "/threads", {});
    await turn(thread, "one");
    await turn(thread, "two");
    const history = await call("POST", `/threads/${thread}/history`, { limit: 50 }) as Array<{ checkpoint: { checkpoint_id: string } }>;
    const earliest = history.at(-1)!.checkpoint.checkpoint_id;
    await call("POST", `/threads/${thread}/runs/wait`, { assistant_id: "echoer", input: { messages: [{ role: "user", content: "fork" }] }, checkpoint: { checkpoint_id: earliest, checkpoint_ns: "" } });
    expect(brief(await messagesOf(thread))).toEqual(["human:fork", "ai:fork"]);
  });

  it("a run started from a later turn's first checkpoint keeps the turns before that turn", async () => {
    const { thread_id: thread } = await call("POST", "/threads", {});
    await turn(thread, "one");
    await turn(thread, "two");
    await turn(thread, "three");
    const history = await call("POST", `/threads/${thread}/history`, { limit: 50 }) as Array<{ checkpoint: { checkpoint_id: string }; values: { messages?: Message[] } }>;
    const secondTurnStart = history.filter((item) => (item.values.messages ?? []).length === 2).at(-1)!.checkpoint.checkpoint_id;
    await call("POST", `/threads/${thread}/runs/wait`, { assistant_id: "echoer", input: { messages: [{ role: "user", content: "fork" }] }, checkpoint: { checkpoint_id: secondTurnStart, checkpoint_ns: "" } });
    const expected = ["human:one", "ai:one", "human:fork", "ai:fork"];
    expect(brief(await messagesOf(thread))).toEqual(expected);
    const { thread_id: copy } = await call("POST", `/threads/${thread}/copy`, {});
    expect(brief(await messagesOf(copy))).toEqual(expected);
  });

  it("a queued run's values frames carry the turns of the run before it, as the state does once it ends", async () => {
    const { thread_id: thread } = await call("POST", "/threads", {});
    await call("POST", `/threads/${thread}/runs/wait`, { assistant_id: "pauser", input: { messages: [{ role: "user", content: "one" }] } });
    await call("POST", `/threads/${thread}/runs`, { assistant_id: "pauser", input: { messages: [{ role: "user", content: "two" }] } });
    const response = await fetch(`${handle!.url}/threads/${thread}/runs/stream`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ assistant_id: "pauser", input: { messages: [{ role: "user", content: "three" }] }, multitask_strategy: "enqueue", stream_mode: ["values"] })
    });
    const text = await response.text();
    const frames = [...text.matchAll(/event: values\ndata: (.*)/g)].map((match) => JSON.parse(match[1]!) as { messages?: Message[] });
    const last = frames.filter((frame) => (frame.messages ?? []).length > 0).at(-1)!;
    const final = await messagesOf(thread);
    expect(final.map((message) => message.type)).toEqual(["human", "ai", "human", "ai", "human", "ai"]);
    expect(last.messages).toEqual(final);
  });
});
