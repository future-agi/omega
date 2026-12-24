import {
  createMockDecompositionProvider,
  createSocietyTreeControl,
  type SocietyRemoteControlRequest,
} from "@omega/core";
import { expect, it } from "vitest";
import { StudioSocietyWatch, controlStudioSociety } from "./watch.js";

it("steers a member on a swarm hub's worker through the hub", async () => {
  const sent: SocietyRemoteControlRequest[] = [];
  const control = createSocietyTreeControl({
    remote: { control: async (request) => (sent.push(request), "queued") },
  });
  const frames: string[] = [];
  const watch = new StudioSocietyWatch({
    prefix: "unit",
    runId: "studio-run",
    emit: (frame) => frames.push(JSON.stringify(frame)),
  });
  let started!: () => void;
  let finish!: (answer: string) => void;
  const working = new Promise<void>((resolve) => {
    started = resolve;
  });
  const run = watch.run(
    {
      goal: "Steer a remote member",
      successCriteria: ["The member finishes"],
      budget: { steps: 2, depthRemaining: 0 },
      authorityScope: ["inspect"],
    },
    [{ id: "researcher", name: "Researcher", capabilities: "research inspect" }],
    { societyId: "remote" },
    {
      control,
      maxWallClockMs: 30_000,
      runtimeOptions: {
        roleSource: "fixed",
        decompositionProvider: createMockDecompositionProvider([
          {
            id: "first",
            objective: "Inspect the first part",
            role: "researcher",
            dependsOn: [],
            successCriterion: "It is inspected",
          },
        ]),
        workerExecutor: () =>
          new Promise<string>((resolve) => {
            finish = resolve;
            started();
          }),
      },
    },
  );
  await working;
  const taskId = /"taskId":"([^"]+:member-task:1)"/u.exec(frames.join("\n"))![1]!;
  const answer = await controlStudioSociety({
    runId: "studio-run",
    scope: "member",
    action: "steer",
    taskId,
    note: "check the tests",
  });
  finish("inspected");
  await run;
  expect(answer).toMatchObject({ status: "queued", taskId });
  expect(sent).toEqual([
    expect.objectContaining({ action: "steer", memberId: "first", note: "check the tests" }),
  ]);
});
