// An Omega agent asks a person: Studio takes the answer, and refuses every other decision before it takes the run, so that
// the question can still be answered. The real agent and server; a scripted model.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createOmegaAgent } from "@omega/agent-harness/agents";
import { functionModel } from "@omega/core/testing";
import { omegaAgentEntry, omegaAgentEntryKind } from "@omega/studio-adapter-omega-agents";
import { listInterrupts, resolveInterrupt, StudioClient } from "@omega/studio-protocol/client";
import { afterEach, expect, it } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** An agent that asks for a color, and with `writes` wants to write a file in the same turn. */
async function asked(writes = false) {
  const root = await mkdtemp(path.join(tmpdir(), "studio-agent-question-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const got: unknown[] = [];
  const write = { id: "w1", name: "file_write", arguments: { path: "a.txt", content: "x\n" } };
  const entry = omegaAgentEntry({
    id: "painter",
    name: "Painter",
    create: () =>
      createOmegaAgent({
        workspaceRoot: root,
        durableApprovals: true,
        ask: [
          {
            name: "color",
            description: "Asks for a color.",
            question: "Which color?",
            answerSchema: {
              type: "object",
              properties: { color: { type: "string", enum: ["red", "blue"] } },
              required: ["color"],
              additionalProperties: false,
            },
            run: (answer) => {
              got.push(answer);
              return "noted";
            },
          },
        ],
        provider: functionModel({
          id: "painter-model",
          stream: true,
          respond: (request) =>
            request.messages.some((message) => message.role === "tool")
              ? "painted"
              : {
                  toolCalls: [
                    { id: "q1", name: "omega_ask_color", arguments: {} },
                    ...(writes ? [write] : []),
                  ],
                },
        }),
      }),
  });
  const store = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const server = await startStudioServer({
    devStore: store,
    project: {
      root,
      name: "Painter",
      source: "manifest",
      secretValues: [],
      entries: [
        {
          id: "painter",
          kind: "omega-agent",
          label: "Painter",
          source: { module: "painter.ts", export: "painter" },
          body: omegaAgentEntryKind.load(entry),
        },
      ],
    },
  });
  cleanups.push(async () => {
    await server.close();
    store.close();
  });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: "painter" });
  const run = await client.sendChatMessage(thread.id, { message: "Paint it" });
  expect(run.status).toBe("waiting");
  const [question] = (await listInterrupts(client, { runId: run.id })).interrupts;
  return { client, thread, run, question: question!, got, root };
}

it("takes the answer, and the agent goes on with it", async () => {
  const { client, run, question, got } = await asked();
  expect(question).toMatchObject({ decisions: ["approve"], label: "Omega Agents: 1 question" });
  const { receipt } = await resolveInterrupt(client, question.id, {
    decision: "approve",
    answer: { q1: { color: "blue" } },
  });
  expect((await client.join(run.id)).status).toBe("succeeded");
  expect(got).toEqual([{ color: "blue" }]);
  // The answer is the agent's alone: what Studio keeps of the decision says that it was given.
  expect(receipt.summary).toBe("Answered Omega Agents: 1 question");
  const kept = [
    receipt,
    await client.getRun(run.id),
    await listInterrupts(client, { runId: run.id, status: "all" }),
  ];
  expect(JSON.stringify(kept).split('"color":"blue"')).toHaveLength(1);
});

it("refuses any other decision before it takes the run, which still waits and can be answered", async () => {
  const { client, run, question, got } = await asked();
  for (const [decision, code] of [
    [{ decision: "approve" }, "invalid_answer"],
    [{ decision: "approve", answer: {} }, "invalid_answer"],
    [{ decision: "approve", answer: { q1: { color: "green" } } }, "invalid_answer"],
    [{ decision: "approve", answer: { q1: { color: "red" }, q2: 1 } }, "invalid_answer"],
    [{ decision: "reject", reason: "no" }, "invalid_decision"],
  ] as const)
    await expect(resolveInterrupt(client, question.id, decision)).rejects.toMatchObject({
      status: 422,
      code,
    });
  // Nor does the run's own resume route: it names the question as well.
  const waiting = await client.getRun(run.id);
  const checkpointId = waiting.checkpoints.at(-1)!.id;
  await expect(
    client.resume(run.id, { checkpointId, approval: { nodeId: "agent", approved: true } }),
  ).rejects.toMatchObject({ status: 409 });
  expect((await client.getRun(run.id)).status).toBe("waiting");
  await resolveInterrupt(client, question.id, {
    decision: "approve",
    answer: { q1: { color: "red" } },
  });
  expect((await client.join(run.id)).status).toBe("succeeded");
  expect(got).toEqual([{ color: "red" }]);
});

it("answers a question and decides the call beside it", async () => {
  for (const runs of [true, false]) {
    const { client, run, question, got, root } = await asked(true);
    expect(question.label).toBe("Omega Agents: 1 guarded call and 1 question");
    await resolveInterrupt(client, question.id, {
      decision: "approve",
      answer: { q1: { color: "red" } },
      ...(runs ? {} : { calls: { w1: false } }),
    });
    expect((await client.join(run.id)).status).toBe("succeeded");
    expect(got).toEqual([{ color: "red" }]);
    expect(await readFile(path.join(root, "a.txt"), "utf8").catch(() => "none")).toBe(
      runs ? "x\n" : "none",
    );
  }
});
