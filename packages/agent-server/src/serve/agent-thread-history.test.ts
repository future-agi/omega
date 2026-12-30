// A conversation over the LangGraph wire, through the worker that runs the project's code: the model is given the thread's
// earlier turns with each new message, and a run that a schedule starts on that thread is given none. Loopback only.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
let handle: AgentServerHandle | undefined;
let root = "";
afterEach(async () => {
  try {
    await handle?.close();
  } finally {
    if (root !== "") await rm(root, { recursive: true, force: true });
  }
});

it("a thread of an agent entry is a conversation for the model; a schedule's run on it is not", {
  timeout: 120_000,
}, async () => {
  const parent = path.join(REPO, ".omega", "agent-thread-history");
  await mkdir(parent, { recursive: true });
  root = await mkdtemp(path.join(parent, "project-"));
  await writeFile(
    path.join(root, "agent.ts"),
    [
      'import { agent, createOmega, InMemoryTraceSink } from "@omega/core";',
      'export const helper = agent({ id: "helper", name: "Helper", instructions: "Answer briefly.", model: "reader", memory: false });',
      // Answers with what it was given after its instructions.
      'const given = (messages) => messages.filter((message) => message.role !== "system").map((message) => String(message.content)).join(" | ");',
      'const reader = { id: "reader", supports: ["text"], generate: async (request) => { const said = given(request.messages); if (said.endsWith("slow")) await new Promise((resolve) => setTimeout(resolve, 1500)); return { content: `[${said}]` }; } };',
      "export const app = createOmega({ providers: [reader], agents: [helper], trace: new InMemoryTraceSink() });",
      "",
    ].join("\n"),
  );
  await writeFile(
    path.join(root, "omega.studio.json"),
    JSON.stringify({
      name: "thread-history",
      entries: [{ id: "helper", kind: "agent", module: "./agent.ts", export: "helper" }],
    }),
  );
  const token = mintServeToken();
  handle = await startAgentServer({
    projectPath: root,
    port: 0,
    token,
    storePath: path.join(root, "serve.sqlite"),
    env: { PATH: process.env.PATH ?? "" },
    workerExecArgv: [],
  });
  const call = async (method: string, route: string, body?: unknown): Promise<any> => {
    const response = await fetch(`${handle!.url}${route}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    expect(response.status, text).toBeLessThan(300);
    return text === "" ? undefined : JSON.parse(text);
  };
  const { thread_id: thread } = await call("POST", "/threads", {});
  const answers = async (): Promise<string[]> =>
    (
      (await call("GET", `/threads/${thread}/state`)).values.messages as {
        type: string;
        content: string;
      }[]
    )
      .filter((message) => message.type === "ai")
      .map((message) => message.content);
  const input = (content: string) => ({ messages: [{ role: "user", content }] });
  await call("POST", `/threads/${thread}/runs/wait`, {
    assistant_id: "helper",
    input: input("one"),
  });
  await call("POST", `/threads/${thread}/runs/wait`, {
    assistant_id: "helper",
    input: input("two"),
  });
  expect(await answers()).toEqual(["[one]", "[one | [one] | two]"]);

  const cron = await call("POST", `/studio/v1/threads/${thread}/crons`, {
    schedule: "0 0 1 1 *",
    input: input("daily report"),
  });
  await call("POST", `/studio/v1/crons/${cron.id}/run`, {});
  await expect
    .poll(async () => (await answers()).at(-1), { timeout: 30_000 })
    .toBe("[daily report]");
  // The same when it has to wait for the thread's running run first.
  const running = call("POST", `/threads/${thread}/runs/wait`, {
    assistant_id: "helper",
    input: input("slow"),
  });
  await expect
    .poll(async () => (await call("GET", `/threads/${thread}`)).status, { timeout: 30_000 })
    .toBe("busy");
  await call("POST", `/studio/v1/crons/${cron.id}/run`, {});
  await running;
  await expect
    .poll(async () => (await answers()).slice(-2), { timeout: 30_000 })
    .toEqual([expect.stringMatching(/^\[one \| .* \| slow\]$/), "[daily report]"]);

  // A message edited in the thread's state is what the next turn is given.
  const { thread_id: edited } = await call("POST", "/threads", {});
  await call("POST", `/threads/${edited}/runs/wait`, {
    assistant_id: "helper",
    input: input("one"),
  });
  const [human] = (await call("GET", `/threads/${edited}/state`)).values.messages;
  await call("POST", `/threads/${edited}/state`, {
    values: { messages: [{ ...human, content: "uno" }] },
  });
  const { messages } = await call("POST", `/threads/${edited}/runs/wait`, {
    assistant_id: "helper",
    input: input("two"),
  });
  expect(messages.map((message: { content: string }) => message.content)).toEqual([
    "uno",
    "[one]",
    "two",
    "[uno | [one] | two]",
  ]);
});
