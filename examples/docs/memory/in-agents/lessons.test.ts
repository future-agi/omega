// A failed deploy becomes an agent-scoped lesson with a demoted importance and an expiry; the next run
// of the same agent recalls it; recording the same lesson again refreshes the one copy.
import assert from "node:assert/strict";
import { test } from "node:test";
import { recordOperationalLesson } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { answer, MODEL } from "./replies.ts";
import { main } from "./lessons.ts";

test("a failed tool call becomes a lesson the agent recalls on its next run", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const call = { id: "call_01", name: "deploy", arguments: { service: "billing" } };
  const exchanges = [
    replyExchange(MODEL, { id: "01", toolCalls: [call] }, { tools: ["deploy"] }),
    answer("02", "The deploy failed: deploys are frozen on Fridays.", { toolResultIncludes: ["deploys are frozen on Fridays"] }),
    answer("03", "Deploys are frozen on Fridays, so I did not deploy.")
  ];
  const { result, requests } = await withReplay({ exchanges }, main);

  const [lesson] = await result.memory.list("agent");
  assert.equal(lesson!.agentId, "deployer");
  assert.equal(lesson!.importance, 0.45);
  assert.ok(lesson!.tags.includes("operational-lesson") && lesson!.tags.includes("deploy"));
  assert.equal(typeof lesson!.metadata?.expiresAt, "string");
  assert.equal(result.first.memoriesRecalled, undefined);
  assert.deepEqual(result.second.memoriesRecalled?.map((r) => r.content), [lesson!.content]);
  assert.match(requests[2]!.view.system, /\[agent\] t=\S+ recorded-at=\S+ AVOID: deploy failed: /);
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [`stored: ${lesson!.content} (importance 0.45)`]);

  const again = await recordOperationalLesson(result.memory, {
    agentId: "deployer",
    content: lesson!.content,
    tags: ["deploy"],
    importance: 0.9
  });
  assert.equal(again.outcome, "refreshed");
  assert.equal(again.occurrences, 2);
  assert.equal((await result.memory.list("agent")).length, 1);
});
