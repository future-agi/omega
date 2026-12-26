// A Python LangGraph run without an input (`input: null`) goes on from where its thread stands. The run that stopped there has
// nothing left to do, so it ends, superseded by the new run, instead of waiting for ever. A scripted omega-bridge/1 process, real
// Studio routes and SQLite; the same against a real graph is agent-server's langgraph-input-none.integration.test.ts.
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
import { StudioClient, studioAuthorization } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ENTRY: BridgeDescribedEntry = {
  id: "graph",
  label: "Graph",
  framework: "langgraph",
  state: "native",
  streams: ["update"],
  interrupts: true,
  requiredEnv: [],
};
const BREAKPOINT = { breakpoint: "before", node: "second" };
const QUESTION = [{ id: "int-a", value: "go on?" }];

/** The process stops every run that has an input at `stopsAt` (each run with `always`), and ends every other. `hold` keeps the first one going. */
async function serve(
  stopsAt: unknown,
  {
    hold,
    framework = "langgraph",
    always = false,
  }: { hold?: Promise<void>; framework?: string; always?: boolean } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "studio-superseded-run-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const asked: unknown[] = [];
  const bridge = new BridgeClient({ port: 1, token: "scripted" }, async (url, init) => {
    if (!url.endsWith("/omega-bridge/v1/runs"))
      return Response.json({ error: "unsupported" }, { status: 404 });
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    asked.push(request.input);
    if (asked.length === 1) await hold;
    const stops = (always || request.input !== null) && request.resume === null;
    const [event, data] = stops
      ? ["interrupt", { value: stopsAt }]
      : ["final", { output: { done: true } }];
    return new Response(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const described = { ...ENTRY, framework };
  const threads = new BridgeThreadStore(bridgeDataRoot(root, process.env), ENTRY.id);
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const body = bridgeEntryKind.load({
    omegaBridgeEntry: true,
    entry: described,
    client: bridge,
    threads,
    hidden: [],
    lastLine: () => "",
  });
  const source = { module: "./omega.studio.json#bridge", export: ENTRY.id };
  const entries = [{ id: ENTRY.id, kind: "bridge", label: ENTRY.label, source, body }];
  const server = await startStudioServer({
    devStore,
    project: { root, name: "superseded", source: "manifest", secretValues: [], entries },
  });
  cleanups.push(async () => {
    await server.close();
    devStore.close();
  });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = (await client.createThread({ entryId: ENTRY.id })).id;
  const run = async (input: unknown, headers: Record<string, string> = {}, more: object = {}) => {
    const response = await fetch(`${server.url}/studio/v1/threads/${thread}/runs`, {
      method: "POST",
      headers: {
        authorization: studioAuthorization(server.token),
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify({ input, ...more }),
    });
    expect([200, 202]).toContain(response.status);
    return (await response.json()) as { id: string; status: string };
  };
  const ended = async (id: string) => {
    await expect
      .poll(async () => (await client.getRun(id)).status, { timeout: 20_000 })
      .toBe("succeeded");
  };
  return { client, run, ended, asked };
}

const background = { prefer: "respond-async" };

describe("a LangGraph run without an input after a breakpoint", () => {
  it("ends the run that stopped there, before its own start is answered", async () => {
    for (const headers of [{}, background]) {
      const { client, run, ended, asked } = await serve(BREAKPOINT);
      const first = await run({ total: 2 });
      expect(first.status).toBe("waiting");
      const { steps } = await client.getRun(first.id);
      const second = await run(null, headers);
      const left = await client.getRun(first.id);
      expect(left).toMatchObject({
        status: "cancelled",
        policy: { cancellationReason: "superseded", supersededBy: second.id },
      });
      expect(left.steps).toEqual(steps);
      await ended(second.id);
      expect(asked).toEqual([{ total: 2 }, null]);
      // It is over: a late "continue" of it is refused, and nothing is sent.
      await expect(
        client.resume(first.id, { checkpointId: left.checkpoints.at(-1)!.id }),
      ).rejects.toMatchObject({ status: 409 });
      expect(asked).toHaveLength(2);
    }
  });

  it("ends it too when the new run had to wait for it to stop", async () => {
    let letGo = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const { client, run, ended } = await serve(BREAKPOINT, { hold: held });
    const first = await run({ total: 2 }, background);
    const second = await run(null, background, { multitaskStrategy: "enqueue" });
    expect(second.status).toBe("queued");
    letGo();
    await ended(second.id);
    await expect
      .poll(async () => (await client.getRun(first.id)).policy, { timeout: 20_000 })
      .toMatchObject({ supersededBy: second.id });
    expect((await client.getRun(first.id)).status).toBe("cancelled");
  });

  it("ends only the run it goes on from", async () => {
    const { client, run } = await serve(BREAKPOINT);
    const [one, two] = [await run({ total: 1 }), await run({ total: 2 })];
    const three = await run(null);
    expect((await client.getRun(two.id)).policy).toMatchObject({ supersededBy: three.id });
    expect((await client.getRun(one.id)).status).toBe("waiting");
    // Nothing waits any more: the next one ends nothing.
    await run(null);
    expect((await client.getRun(three.id)).status).toBe("succeeded");
    expect((await client.getRun(one.id)).status).toBe("waiting");
  });
});

describe("a LangGraph run without an input at a question", () => {
  it("asks it again in the place of the run before it: the question is open once", async () => {
    const { client, run } = await serve(QUESTION, { always: true });
    const first = await run({ total: 2 });
    const second = await run(null);
    expect(second.status).toBe("waiting");
    expect(await client.getRun(first.id)).toMatchObject({
      status: "cancelled",
      policy: { supersededBy: second.id },
    });
    const { interrupts } = await client.send<{ interrupts: Array<{ runId: string }> }>(
      "GET",
      "/studio/v1/interrupts?status=pending",
    );
    expect(interrupts.map((row) => row.runId)).toEqual([second.id]);
  });
});

describe("a run that keeps waiting", () => {
  it("is one a new input leaves behind, and one of another framework", async () => {
    const message = await serve(BREAKPOINT);
    const stopped = await message.run({ total: 2 });
    await message.run({ total: 3 });
    expect((await message.client.getRun(stopped.id)).status).toBe("waiting");

    const other = await serve("approve?", { framework: "crewai" });
    const waits = await other.run({ total: 2 });
    await other.run(null);
    expect((await other.client.getRun(waits.id)).status).toBe("waiting");
  });
});
