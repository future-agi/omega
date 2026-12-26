/** After `/delete` nothing of the chat stands in a request, though the program that had it goes on. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider, type ModelRequest } from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatBackgroundTask } from "./background-tasks.js";
import { SettledLaneResults } from "./settled-lane-results.js";
import { JobsForModel } from "./tui/jobs-for-model.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers } from "./tui/types.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

/** A chat whose model asks for six files that are not there: after that the runtime warns of the call with what it was made with. */
async function chat() {
  const root = await mkdtemp(path.join(tmpdir(), "omega-later-requests-"));
  cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  vi.stubEnv("OMEGA_HOME", path.join(root, "home"));
  const requests: string[] = [];
  const provider = {
    id: "gpt-4.1",
    supports: ["text", "tools"],
    generate: async (request: ModelRequest) => {
      requests.push(JSON.stringify(request.messages));
      const usage = { inputTokens: 100, outputTokens: 10, totalTokens: 110 };
      const at = request.messages.map(({ role }) => role).lastIndexOf("user");
      const done = request.messages.slice(at).filter(({ role }) => role === "tool").length;
      const read = { name: "file_read", arguments: { path: `notes/quokka-${done}.md` } };
      return JSON.stringify(request.messages[at]).includes("my notes") && done < 6
        ? { content: "", toolCalls: [{ id: `call_${requests.length}`, ...read }], usage }
        : { content: `Answer ${requests.length}.`, usage };
    },
  } as unknown as ModelProvider;
  const said: string[] = [];
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: root },
    args: ["--model", "gpt-4.1", "--no-society-auto", "--no-learning"],
    workspaceRoot: root,
  });
  cleanups.push(async () => controller.stop());
  const nothing = () => {};
  await controller.start({
    onMessage: ({ text }) => said.push(text),
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onStatus: nothing,
    onApproval: nothing,
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  } as TuiEventHandlers);
  const until = (check: () => void) => vi.waitFor(check, { timeout: 20_000, interval: 20 });
  /** Sends a message and returns the first request that it makes. */
  const send = async (text: string): Promise<string> => {
    const before = requests.length;
    const answers = said.filter((line) => /Answer \d+\./u.test(line)).length;
    controller.submit(text);
    await until(() =>
      expect(said.filter((line) => /Answer \d+\./u.test(line)).length).toBeGreaterThan(answers),
    );
    return requests[before]!;
  };
  const remove = async () => {
    controller.dispatchSlash!("/delete confirm");
    await until(() => expect(said.join("\n")).toContain("Deleted the stored transcript"));
    said.length = 0;
  };
  return { send, remove };
}

it("the arguments of its calls are in no later request", async () => {
  const { send, remove } = await chat();
  await send("look at my notes");
  // What the runtime remembers goes along with each message.
  expect(await send("thank you")).toMatch(/tends to FAIL on args.*quokka/u);
  await remove();
  for (const text of ["hello", "and now?"]) expect(await send(text)).not.toMatch(/quokka/iu);
  await remove();
  expect(await send("what do you know?")).not.toMatch(/quokka/iu);
}, 90_000);

const task = (startedAt: string) =>
  ({
    task: {
      id: "bg-1",
      target: "researcher",
      task: "find the quokka",
      result: "it is here",
      startedAt,
    },
    status: "done",
    eventNames: [],
  }) as unknown as { task: ChatBackgroundTask; status: "done"; eventNames: [] };
const minutes = (n: number) => new Date(Date.UTC(2026, 0, 1, 12, n)).toISOString();

it("what waited for its next message goes, and work that began in it reports to no model", () => {
  const results = new SettledLaneResults();
  results.add(task(minutes(1)), "s");
  results.typed("cat quokka", "a line", "s", "here");
  results.add(task(minutes(1)), "another chat");
  results.typed("cat koala", "a line", "another chat", "here");
  results.forget("s", new Date().toISOString());
  expect(results.forModel("s")).toBeUndefined();
  expect(results.forModel("another chat")).toContain("koala");
  expect(results.add(task(minutes(2)), "s")).toBe(
    '"find the quokka" is done. It began before a chat was deleted, so its result is not sent to the model. /tasks shows it.',
  );
  expect(results.forModel("s")).toBeUndefined();
  // Another chat of the window was not deleted: its task reports as before.
  const ofAnother = task(minutes(2));
  ofAnother.task.chat = "another chat";
  expect(results.add(ofAnother, "another chat")).toContain("Your next message takes the result");
  const later = new Date(Date.now() + 1_000).toISOString();
  expect(results.add(task(later), "s")).toContain(
    "Your next message takes the result to the model",
  );
});

it("what is typed after the deletion goes along, also when the deletion is looked at again", async () => {
  const results = new SettledLaneResults();
  const deletedAt = new Date().toISOString();
  results.forget("s", deletedAt);
  await new Promise((resolve) => setTimeout(resolve, 5));
  results.typed("ls", "a line", "s", "here");
  results.forget("s", deletedAt);
  expect(results.forModel("s")).toContain("$ ls");
});

it("a command that it had started is not named any more, and one that is started later is", () => {
  const jobs = new JobsForModel();
  type Table = Parameters<JobsForModel["runsIn"]>[1];
  jobs.runsIn("s", {} as Table);
  const started = (jobId: string, startedAt: string) =>
    ({ jobId, command: `serve ${jobId}`, state: "running", startedAt }) as unknown as ReturnType<
      Table["list"]
    >[number];
  const now = Date.now();
  const [before, after] = [10, 2_000].map((ms) => new Date(now + ms).toISOString());
  const all = [started("quokka", before!), started("koala", after!)];
  expect(jobs.forModel(all, undefined, "s")).toMatch(/quokka[\s\S]*koala/u);
  jobs.forget("s", new Date(now + 1_000).toISOString());
  const told = jobs.forModel(all, undefined, "s");
  expect(told).toContain("koala");
  expect(told).not.toContain("quokka");
});

it("what ran beside it in an earlier window goes with it, and stays with a chat that was not deleted", () => {
  const kept = { id: "1 job_1", command: "serve quokka", state: "left" } as const;
  const jobs = new JobsForModel(() => [kept]);
  expect(jobs.forModel([], undefined, "s")).toContain("not running any more: `serve quokka`");
  jobs.forget("s", new Date().toISOString());
  expect(jobs.forModel([], undefined, "s")).toBeUndefined();
  expect(jobs.forModel([], undefined, "another chat")).toContain("serve quokka");
});
