// The same with a saved session: the answers come to a new agent over the same folder, as after a restart.
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { functionModel, scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { call, cleanup, toolText, workspace } from "./phase3.fixture.js";

const dirs: string[] = [];
afterEach(() => cleanup(dirs));

it.each([
  ["the first fails", ["bad", "write"], [true, true]],
  ["the first of three fails", ["bad", "write", "write"], [true, true, true]],
  ["the second of three fails", ["write", "bad", "write"], [true, true, true]],
  ["the first is refused", ["bad", "write"], [false, true]],
  ["the first fails and the second is refused", ["bad", "write"], [true, false]],
] as const)(
  "steps of one reply that all wait for a person go on after it: %s",
  async (_name, steps, answers) => {
    const root = await workspace(dirs);
    // `bad` writes below a file, which no approval makes possible: the tool returns a failure.
    const turn = steps.map((step, index) =>
      call(`s${index + 1}`, "file_write", {
        path: step === "write" ? `out/${index + 1}.txt` : "data/east.csv/note.txt",
        content: "text",
      }),
    );
    const first = await createOmegaAgent({
      provider: scriptedModel({ turns: [{ toolCalls: turn }] }),
      workspaceRoot: root,
      durableApprovals: true,
      approval: () => "suspend",
    });
    let state = await first.run({ task: "Write the notes.", sessionId: "s1" });
    await first.close();
    const asked: string[] = [];
    const texts = new Map<string, string>();
    for (let round = 0; round < 5 && state.status === "suspended"; round += 1) {
      const ids = state.pendingApproval!.requests.map(({ callId }) => callId);
      asked.push(...ids);
      const next = await createOmegaAgent({
        provider: functionModel({
          id: "scripted",
          respond: (request) => {
            for (const { id } of turn) texts.set(id, toolText(request, id));
            return "done";
          },
        }),
        workspaceRoot: root,
        durableApprovals: true,
        approval: () => "suspend",
      });
      const decisions = Object.fromEntries(
        ids.map((id) => [id, answers[Number(id.slice(1)) - 1]!]),
      );
      state = await next.run({
        sessionId: "s1",
        resume: { approvalId: state.pendingApproval!.approvalId, decisions },
      });
      await next.close();
    }
    expect(state.error).toBeUndefined();
    expect(state.status).toBe("completed");
    expect(asked).toEqual(turn.map(({ id }) => id)); // each once
    for (const [index, step] of steps.entries()) {
      const file = path.join(root, "out", `${index + 1}.txt`);
      if (step === "write" && answers[index]) expect(await readFile(file, "utf8")).toBe("text");
      else await expect(access(file)).rejects.toThrow(/ENOENT/);
      if (step === "bad")
        expect(JSON.parse(texts.get(`s${index + 1}`)!)).toMatchObject(
          answers[index] ? { ok: false } : { approval: "rejected" },
        );
    }
  },
);
