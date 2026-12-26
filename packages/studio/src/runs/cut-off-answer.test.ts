// A run cut off after its answer, through the real Studio routes and SQLite, with a scripted agent process (no real LangGraph: that
// is test_langgraph_cut_off_answer.py). The thread says what became of the answer; Continue sends it once more, or goes on without it.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  BridgeClient,
  type BridgeDescribedEntry,
  type BridgeRunRequest,
  BridgeThreadStore,
  bridgeDataRoot,
  bridgeEntryKind,
} from "@omega/studio-adapter-bridge";
import { StudioClient, StudioClientError } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioWorkerExited } from "../worker/dev-control.js";
import { remoteProject, type StudioRemoteExecute } from "../worker/remote-project.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

const ENTRY: BridgeDescribedEntry = {
  id: "graph",
  label: "Graph",
  framework: "langgraph",
  state: "native",
  streams: ["update"],
  interrupts: true,
  requiredEnv: [],
  checkpointReplay: "idle-root-sdk-v1",
  stateEdit: "native-update-only-v1",
  pauseMarker: "marked-pause-v1",
  pendingInterrupts: "head-v1",
};
const ID = "0123456789abcdef0123456789abcdef";
const frame = (kind: string, data: unknown) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;

/** What the thread shows: its newest checkpoint, the open questions there, and which checkpoint came from which. */
interface Thread {
  head: string;
  open: string[];
  parents: Record<string, string | null>;
  commandKept?: true;
  /** The thread stands in the middle of a step: only a run without an input goes on from there. */
  underWay?: true;
  /** What the agent's process refuses the next request with, before it runs anything. */
  refuses?: string;
}

/**
 * A run that asked at `sdk-1`, got the answer `sent`, and was cut off as soon as Studio had stored the first checkpoint after it. With
 * `later` that checkpoint is a step behind the question, and the thread asks something there that the run has not recorded. With `ended`
 * the graph came to its end there, and the run was cut off when only that was still to be written.
 */
async function cutOff(
  sent: object = { resume: "yes" },
  later?: string,
  ended = false,
  gone: "before the claim" | "with the claim" | "before the agent" | undefined = undefined,
) {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "studio-cut-off-answer-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const thread: Thread = { head: "sdk-1", open: [ID], parents: { "sdk-1": null } };
  const requests: BridgeRunRequest[] = [];
  const replayed: unknown[] = [];
  const cut = { next: false };
  const bridge = new BridgeClient({ port: 1, token: "scripted-token" }, async (url, init) => {
    const body = JSON.parse(String(init.body)) as BridgeRunRequest & { checkpointId?: string };
    if (url.endsWith("/history")) return Response.json({ error: "unsupported" }, { status: 404 });
    if (url.endsWith("/replay")) replayed.push(body.checkpointId);
    else requests.push(body);
    if (thread.refuses !== undefined) {
      const code = thread.refuses;
      delete thread.refuses;
      return new Response(frame("error", { message: "Not this answer", code }), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    const asks = requests.length === 1;
    if (requests.length === 2 && later !== undefined)
      Object.assign(thread, {
        head: later,
        open: ended ? [] : ["another question"],
        parents: { "sdk-1": null, [later]: "sdk-1" },
      });
    const command = (body.resume as { __omega_command__?: Record<string, unknown> } | null)
      ?.__omega_command__;
    if (command?.update !== undefined && command.resume_map === undefined) {
      // An edit of the state: the thread stands at it, unless it was one of a subgraph.
      if (command.checkpoint_ns === undefined)
        Object.assign(thread, {
          head: "sdk-edit",
          parents: { ...thread.parents, "sdk-edit": thread.head },
        });
      return new Response(
        frame("checkpoint", { checkpointId: "sdk-edit", next: ["ask"] }) +
          frame("final", { output: { edited: true } }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    const at = frame("checkpoint", { checkpointId: thread.head, next: ["ask"] });
    const end = asks
      ? frame("interrupt", { pause: "interrupt", value: [{ id: ID, value: "Go on?" }] })
      : frame("final", { output: { done: true } });
    return new Response(at + end, { headers: { "content-type": "text/event-stream" } });
  });
  const threads = new BridgeThreadStore(bridgeDataRoot(root, process.env), ENTRY.id);
  const body = bridgeEntryKind.load({
    omegaBridgeEntry: true,
    entry: ENTRY,
    client: bridge,
    threads,
    hidden: [],
    lastLine: () => "",
  });
  const execute: StudioRemoteExecute = (_generation, attempt) => {
    const run = (options: typeof attempt.options) =>
      attempt.from === undefined
        ? body.fixture.app.runWorkflow(body.workflow, attempt.input, options)
        : body.fixture.app.resumeWorkflow(body.workflow, attempt.input, {
            ...options,
            ...attempt.from,
          });
    if (!cut.next) return run(attempt.options);
    cut.next = false;
    // The agent got the answer, or not: the server is gone before it has heard anything of it.
    if (gone === "before the agent")
      return Promise.reject(new StudioWorkerExited(12345, null, "SIGKILL", "exit"));
    return new Promise((_, reject) => {
      const onEvent: typeof attempt.options.onEvent = async (event) => {
        await attempt.options.onEvent?.(event);
        if (event.kind !== "workflow.checkpointed") return;
        if (ended && event.checkpoint?.phase !== "finished") return;
        reject(new StudioWorkerExited(12345, null, "SIGKILL", "exit"));
        await new Promise(() => undefined); // Nothing of this attempt goes on.
      };
      void run({ ...attempt.options, onEvent });
    });
  };
  const described = {
    id: ENTRY.id,
    kind: "bridge",
    label: ENTRY.label,
    source: { module: "./omega.studio.json#bridge", export: ENTRY.id },
    body: { workflow: body.workflow, agents: [], tools: [], runnable: true },
  };
  const history = async () => ({
    status: "ok",
    checkpoints: Object.entries(thread.parents)
      .reverse()
      .map(([id, parent]) => ({
        checkpoint_id: id,
        parent_checkpoint_id: parent,
        checkpoint_ns: "",
        next: [],
        values: {},
      })),
  });
  const pending = async () => ({
    checkpointId: thread.head,
    interruptIds: thread.open,
    ...(thread.commandKept === true ? { commandKept: true } : {}),
    ...(thread.underWay === true ? { underWay: true } : {}),
  });
  const none = undefined;
  const project = remoteProject(
    {
      root,
      name: "Cut off",
      source: "manifest",
      secretValues: [],
      tracing: "off",
      entries: [described],
    },
    1,
    execute,
    none,
    none,
    none,
    none,
    history as never,
    none,
    none,
    none,
    none,
    none,
    pending as never,
  );
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const server = await startStudioServer({ devStore, project });
  cleanups.push(async () => {
    await server.close();
    devStore.close();
  });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const { id } = await client.createThread({ entryId: ENTRY.id });
  const run = await client.runOnThread(id, { input: { message: "first" } });
  expect(run.status).toBe("waiting");
  const at = `/studio/v1/runs/${encodeURIComponent(run.id)}`;
  cut.next = true;
  if (gone === "before the claim" || gone === "with the claim") {
    // The write of the claim gets no answer any more: whether it is there, nobody knows.
    const { runs } = devStore;
    const saveIf = runs.saveIf!.bind(runs);
    runs.saveIf = async (...save) => {
      cut.next = false;
      runs.saveIf = saveIf;
      if (gone === "with the claim") await saveIf(...save);
      throw new Error("The connection is gone");
    };
  }
  const answered = client.send("POST", `${at}/resume`, {
    checkpointId: run.lastCheckpointId,
    command: sent,
  });
  await expect(answered).rejects.toMatchObject({ status: 503 });
  expect((await client.getRun(run.id)).status).toBe("interrupted");
  return {
    thread,
    requests,
    replayed,
    cut,
    goOn: () => client.send<{ status: string }>("POST", `${at}/continue`, {}),
    edit: (more: object = {}) =>
      client.send("POST", `/studio/v1/threads/${encodeURIComponent(id)}/state`, {
        values: { note: "n" },
        asNode: "ask",
        ...more,
      }),
    another: () => client.runOnThread(id, { input: { message: "second" } }),
    answer: async (value: string) => {
      const list = await client.send<{ interrupts: Array<{ id: string }> }>(
        "GET",
        `/studio/v1/interrupts?runId=${encodeURIComponent(run.id)}`,
      );
      return client.send(
        "POST",
        `/studio/v1/interrupts/${encodeURIComponent(list.interrupts[0]!.id)}/resolve`,
        { decision: "answer", answer: value },
      );
    },
    status: async () => (await client.getRun(run.id)).status,
    /** The rows of the run as a server left them that died while a decision held them. */
    heldSince: (at: string) =>
      devStore.sqlite
        .prepare(
          "UPDATE studio_interrupts SET status = 'resolving', claim_id = 'receipt_gone', updated_at = ? WHERE run_id = ?",
        )
        .run(at, run.id),
    waits: async () => {
      const path = `/studio/v1/interrupts?status=pending&runId=${encodeURIComponent(run.id)}`;
      const list = await client.send<{ interrupts: Array<{ checkpointId: string }> }>("GET", path);
      return list.interrupts.length;
    },
  };
}
const resumes = (value: unknown, more: object = {}) => ({
  __omega_command__: { resume_map: { [ID]: value }, ...more },
});

describe("Continue of a run that was cut off after its answer", () => {
  it("sends the answer once more while the question still waits in the thread", async () => {
    const { goOn, requests, replayed } = await cutOff();
    expect((await goOn()).status).toBe("succeeded");
    expect(requests.slice(1).map((request) => request.resume)).toEqual([
      resumes("yes"),
      resumes("yes"),
    ]);
    expect(replayed).toEqual([]);
  });

  it("takes an answer for a question that a decision held when its server went away, and lists it once", async () => {
    const { answer, heldSince, requests, waits, status } = await cutOff();
    heldSince(new Date().toISOString());
    await expect(answer("no")).rejects.toMatchObject({ code: "idempotency_in_flight" });
    heldSince("2026-01-01T00:00:00.000Z");
    expect(await waits()).toBe(1);
    await answer("no");
    await vi.waitFor(async () => expect(await status()).toBe("succeeded"));
    expect(requests.at(-1)!.resume).toEqual(resumes("no"));
    expect(await waits()).toBe(0);
  });

  it("closes it when the run has gone on and waits for something else", async () => {
    const { goOn, heldSince, waits } = await cutOff();
    heldSince("2026-01-01T00:00:00.000Z");
    expect((await goOn()).status).toBe("succeeded");
    expect(await waits()).toBe(0);
  });

  it("knows the answer of a run that was cut off before the agent had said anything", async () => {
    for (const gone of ["before the claim", "with the claim", "before the agent"] as const) {
      const { goOn, requests, replayed } = await cutOff(undefined, undefined, false, gone);
      expect(requests.length, gone).toBe(1);
      expect((await goOn()).status, gone).toBe("succeeded");
      expect(requests.at(-1)!.resume).toEqual(resumes("yes"));
      expect(replayed).toEqual([]);
    }
    const used = await cutOff(undefined, undefined, false, "before the agent");
    Object.assign(used.thread, {
      head: "sdk-2",
      open: [],
      parents: { "sdk-1": null, "sdk-2": "sdk-1" },
    });
    expect((await used.goOn()).status).toBe("succeeded");
    expect(used.requests.at(-1)).toMatchObject({ resume: null, input: null });
    expect(used.replayed).toEqual([]);
  });

  it("stays as it was when the graph refuses to go on before anything ran", async () => {
    for (const code of ["invalid_resume_command", "unsupported_resume"]) {
      const { goOn, thread, status, requests } = await cutOff();
      thread.refuses = code;
      await expect(goOn()).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining("Nothing ran"),
        details: { refusal: "bridge_resume_refused_before_execution" },
      });
      expect(await status()).toBe("interrupted");
      expect((await goOn()).status).toBe("succeeded");
      expect(requests.at(-1)!.resume).toEqual(resumes("yes"));
    }
  });

  it("goes on without it once the thread is behind the question, or waits for something else there", async () => {
    for (const now of [
      { head: "sdk-3", open: [], parents: { "sdk-1": null, "sdk-2": "sdk-1", "sdk-3": "sdk-2" } },
      { head: "sdk-1", open: ["another question"] },
    ]) {
      const { thread, goOn, requests, replayed } = await cutOff();
      Object.assign(thread, now);
      expect((await goOn()).status).toBe("succeeded");
      expect(requests.at(-1)).toMatchObject({ resume: null, input: null });
      expect([requests.length, replayed.length]).toEqual([3, 0]);
    }
  });

  it("sends nothing when the thread does not show that it came from the question", async () => {
    const { thread, goOn, requests, status } = await cutOff();
    Object.assign(thread, {
      head: "sdk-9",
      open: ["another question"],
      parents: { "sdk-9": "sdk-8", "sdk-1": null },
    });
    const refused = await goOn().catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(StudioClientError);
    expect(refused).toMatchObject({ status: 409, details: { refusal: "interrupt_pending" } });
    expect([requests.length, await status()]).toEqual([2, "interrupted"]);
  });

  it("goes on without an answer when the thread asks what the run did not record", async () => {
    for (const parents of [
      undefined,
      { "sdk-1": null, "sdk-2": "sdk-1", "sdk-3": "sdk-2" },
      { "sdk-1": null, "sdk-2": "sdk-1", "sdk-3": "sdk-1" },
    ]) {
      const { thread, goOn, requests, replayed, status } = await cutOff({ resume: "yes" }, "sdk-2");
      if (parents !== undefined) Object.assign(thread, { head: "sdk-3", parents });
      if (parents?.["sdk-3"] === "sdk-1") {
        await expect(goOn()).rejects.toMatchObject({ details: { refusal: "interrupt_pending" } });
        expect([requests.length, await status()]).toEqual([2, "interrupted"]);
        continue;
      }
      expect((await goOn()).status).toBe("succeeded");
      expect(requests.at(-1)).toMatchObject({ resume: null, input: null });
      expect([requests.length, replayed.length]).toEqual([3, 0]);
    }
  });

  it("goes on from the thread when it stands in the middle of a step", async () => {
    for (const later of [undefined, "sdk-2"]) {
      const { thread, goOn, requests, replayed } = await cutOff(undefined, later);
      Object.assign(thread, { open: [], underWay: true });
      expect((await goOn()).status).toBe("succeeded");
      expect(requests.at(-1)).toMatchObject({ resume: null, input: null });
      expect(replayed).toEqual([]);
    }
  });

  it("ends the run when the graph had ended and only that was not written", async () => {
    const { goOn, requests, replayed } = await cutOff(undefined, "sdk-2", true);
    expect((await goOn()).status).toBe("succeeded");
    expect(requests.at(-1)).toMatchObject({ resume: null, input: null });
    expect([requests.length, replayed]).toEqual([3, []]);
    // Somebody else has taken the thread further: this run does not go on from there.
    const other = await cutOff(undefined, "sdk-2", true);
    Object.assign(other.thread, { head: "sdk-3", parents: { "sdk-2": null, "sdk-3": "sdk-2" } });
    await other.goOn();
    expect(other.requests.at(-1)).not.toMatchObject({ resume: null });
  });

  it("does not go past an edit of the thread's state made since: it is refused, and nothing runs", async () => {
    const { thread, goOn, edit, another, requests, replayed, status } = await cutOff(
      undefined,
      "sdk-2",
    );
    thread.open = [];
    await edit();
    const before = requests.length;
    await expect(goOn()).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("Continue would lose the edit"),
      details: { refusal: "state_edited_after_stop" },
    });
    expect([requests.length, replayed, await status()]).toEqual([before, [], "interrupted"]);
    await another();
    await expect(goOn()).rejects.toMatchObject({ details: { refusal: "newer_run_on_thread" } });
  });

  it("does not go back behind a newer run of the thread", async () => {
    for (const ended of [true, false]) {
      const { thread, goOn, another, requests, replayed, status } = await cutOff(
        undefined,
        "sdk-2",
        ended,
      );
      thread.open = [];
      await another();
      Object.assign(thread, { head: "sdk-5", parents: { ...thread.parents, "sdk-5": "sdk-2" } });
      const before = requests.length;
      await expect(goOn()).rejects.toMatchObject({
        status: 409,
        details: { refusal: "newer_run_on_thread" },
      });
      expect([requests.length, replayed, await status()]).toEqual([before, [], "interrupted"]);
    }
  });

  it("goes on after an edit of a subgraph, whose state is its own", async () => {
    const { thread, goOn, edit, replayed } = await cutOff(undefined, "sdk-2");
    thread.open = [];
    await edit({ checkpointNs: "sub:task-1" });
    expect((await goOn()).status).toBe("succeeded");
    expect(replayed).toEqual(["sdk-2"]);
  });

  it("sends an update beside the answer again only when the thread did not keep it", async () => {
    const command = { resume: "yes", update: { note: "n" } };
    for (const kept of [true, false]) {
      const { thread, goOn, requests } = await cutOff(command);
      if (kept) thread.commandKept = true;
      expect((await goOn()).status).toBe("succeeded");
      expect(requests.at(-1)!.resume).toEqual(
        resumes("yes", kept ? {} : { update: { note: "n" } }),
      );
    }
  });

  it("takes another answer from the list, and keeps that one when it is cut off as well", async () => {
    const { answer, cut, goOn, requests, status } = await cutOff();
    cut.next = true;
    await answer("no").catch(() => undefined);
    await vi.waitFor(async () => expect(await status()).toBe("interrupted"));
    expect((await goOn()).status).toBe("succeeded");
    expect(requests.slice(1).map((request) => request.resume)).toEqual([
      resumes("yes"),
      resumes("no"),
      resumes("no"),
    ]);
  });
});
