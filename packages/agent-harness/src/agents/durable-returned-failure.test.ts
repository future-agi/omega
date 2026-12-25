import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { functionModel, scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { call, cleanup, toolText, workspace } from "./phase3.fixture.js";
import { readOmegaAgentSession } from "./session-read.js";

const dirs: string[] = [];
afterEach(() => cleanup(dirs));

// A write that returned a failure has a known outcome: the session can wait for a person after it, and the resumed turn
// gives the model that failure without trying the write again.
it("a failed write before a call that waits: the session suspends, and the resume neither repeats nor forgets the failure", async () => {
  const root = await workspace(dirs);
  const turn = [
    call("w1", "file_write", { path: "data/east.csv/note.txt", content: "one" }),
    call("w2", "file_write", { path: "out/b.txt", content: "B" }),
  ];
  const first = await createOmegaAgent({
    provider: scriptedModel({ turns: [{ toolCalls: turn }] }),
    workspaceRoot: root,
    durableApprovals: true,
    approval: (request) => (request.callId === "w1" ? true : "suspend"),
  });
  const suspended = await first.run({ task: "Write the notes.", sessionId: "s1" });
  await first.close();
  expect(suspended.error).toBeUndefined();
  expect(suspended.status).toBe("suspended");
  expect(suspended.pendingApproval?.requests.map((request) => request.callId)).toEqual(["w2"]);

  // The write would succeed now, so a second try would leave the file behind.
  const east = path.join(root, "data", "east.csv");
  await rm(east);
  await mkdir(east);
  let failure = "";
  const second = await createOmegaAgent({
    provider: functionModel({
      id: "scripted",
      respond: (request) => {
        failure = toolText(request, "w1");
        return "done";
      },
    }),
    workspaceRoot: root,
    durableApprovals: true,
  });
  const resumed = await second.run({
    sessionId: "s1",
    resume: { approvalId: suspended.pendingApproval!.approvalId, decisions: { w2: true } },
  });
  await second.close();
  expect(resumed.status).toBe("completed");
  expect(JSON.parse(failure)).toMatchObject({ ok: false, error: expect.any(String) });
  expect(await readFile(path.join(root, "out", "b.txt"), "utf8")).toBe("B");
  await expect(readFile(path.join(east, "note.txt"), "utf8")).rejects.toThrow(/ENOENT/);
});

it("a run stopped after a failed write says that the write failed, not that its outcome is unknown", async () => {
  const root = await workspace(dirs);
  const stop = new AbortController();
  const agent = await createOmegaAgent({
    provider: scriptedModel({
      turns: [
        {
          toolCalls: [
            call("w1", "file_write", { path: "data/east.csv/note.txt", content: "one" }),
            call("w2", "file_write", { path: "out/b.txt", content: "B" }),
          ],
        },
      ],
    }),
    workspaceRoot: root,
    durableApprovals: true,
    approval: (request) => {
      if (request.callId === "w2") stop.abort(new Error("Stopped by a person."));
      return true;
    },
  });
  const stopped = await agent.run({
    task: "Write the notes.",
    sessionId: "s1",
    signal: stop.signal,
  });
  await agent.close();
  expect(stopped.status).toBe("canceled");
  const session = await readOmegaAgentSession(root, "s1");
  expect(session?.execution).toBe("interrupted");
  expect(session?.uncertainEffects).toContainEqual(
    expect.stringMatching(
      /^file_write \{"path":"data\/east\.csv\/note\.txt","content":"one"\} \[failed, not in the conversation\] step /,
    ),
  );
});
