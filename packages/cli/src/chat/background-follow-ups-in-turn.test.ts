import { expect, it } from "vitest";
import {
  createLaneFixture,
  readFixtureTool,
  callTool,
  reply,
  ScriptedProvider,
  settle,
} from "./lane-runtime-fixture.test-helper.js";

it("two follow-ups to one task in the same moment both reach it", async () => {
  const provider = new ScriptedProvider([
    reply("first answer"),
    callTool("call-1", "read_fixture"),
    reply("second answer"),
  ]);
  const { runtime } = await createLaneFixture({ provider, tools: [readFixtureTool()] });
  await runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "read the notes" });
  await settle(runtime);
  const send = (message: string) =>
    runtime.continueBackgroundTask({ id: "bg-1", message, source: "chat-agent" });
  const [one, two] = await Promise.all([send("look at the header"), send("look at the footer")]);
  expect(one).toMatchObject({ ok: true, mode: "continued", attempt: 2 });
  expect(two).toMatchObject({ ok: true, mode: "steered" });
  await settle(runtime);
  const sent = JSON.stringify(provider.requests.at(-1));
  expect(sent).toContain("look at the header");
  expect(sent).toContain("look at the footer");
  expect(runtime.tasks[0]).toMatchObject({ status: "done", result: "second answer" });
});

it("a task is resumed once when it is asked for twice in the same moment", async () => {
  const provider = new ScriptedProvider([
    () => {
      throw new Error("the model is away");
    },
    reply("the answer"),
  ]);
  const { runtime } = await createLaneFixture({ provider });
  await runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "read the notes" });
  await settle(runtime);
  expect(runtime.tasks[0]!.status).toBe("failed");
  const said = await Promise.all([1, 2].map(() => runtime.resumeBackgroundTask("bg-1", false)));
  expect(said[1]).toContain("bg-1 is already running");
  await settle(runtime);
  expect(provider.requests).toHaveLength(2);
  expect(runtime.tasks[0]).toMatchObject({ status: "done", result: "the answer" });
});
