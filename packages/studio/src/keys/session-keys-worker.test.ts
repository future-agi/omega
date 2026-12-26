// A key given in Studio's page, with the real worker, server and routes: a project whose code makes its provider when it
// loads sends the key at once, in the same worker, and no longer once the key is forgotten. The model and the key check
// are one small server on this machine, reached through OPENAI_BASE_URL; the keys are made up.
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { withStudioToken } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioWorkerHost } from "../worker/host.js";
import { studioProvider } from "./providers.js";
import { StudioSessionKeys } from "./session-keys.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Answers as OpenAI answers a good key, and keeps which key asked for what. */
async function modelServer() {
  const asked: string[] = [];
  const server = createServer((req, res) => {
    const key = (req.headers.authorization ?? "(no key)").replace("Bearer ", "");
    asked.push(`${req.method} ${req.url} ${key}`);
    req.resume().on("end", () => {
      if (req.url !== "/v1/responses") {
        res.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}');
        return;
      }
      const response = {
        id: "resp_1",
        object: "response",
        status: "completed",
        model: "gpt-4o-mini",
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        output: [
          {
            id: "m",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "It ships Thursday.", annotations: [] }],
          },
        ],
      };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "m", output_index: 0, content_index: 0, delta: "It ships Thursday." })}\n\n`,
      );
      res.end(
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanups.push(() => new Promise((done) => server.close(done)));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    take: () => asked.splice(0),
  };
}

/** An agent with one provider, made when the project loads. */
const DESK = `
    import { agent, createOmega, createProviderFromModel } from "@omega/core";
    export const desk = agent({ id: "desk", name: "Desk", instructions: "Help.", model: "openai:gpt-4o-mini", memory: false });
    const provider = createProviderFromModel("openai:gpt-4o-mini", { retry: false });
    export const app = (studio) => createOmega({ agents: [desk], providers: [provider], ...studio });
  `;

/**
 * An agent with a provider for each customer, made at that customer's first message from the variable its code sets, and
 * a shared one, made when the project loads.
 */
const CUSTOMERS = `
    import { agent, createOmega, createProviderFromModel } from "@omega/core";
    const make = () => createProviderFromModel("openai:gpt-4o-mini", { retry: false });
    const made = new Map([["shared", make()]]);
    function providerOf(request) {
      const customer = /customer (\\w+)/.exec(JSON.stringify(request.messages))[1];
      if (!made.has(customer)) {
        process.env.OPENAI_API_KEY = "customer-key-" + customer;
        made.set(customer, make());
      }
      return made.get(customer);
    }
    export const desk = agent({ id: "desk", name: "Desk", instructions: "Help.", model: "openai:gpt-4o-mini", memory: false });
    const router = { id: "openai:gpt-4o-mini", supports: ["text"], generate: (request, ...rest) => providerOf(request).generate(request, ...rest) };
    export const app = (studio) => createOmega({ agents: [desk], ...studio, providers: [router] });
  `;

async function dev(
  model: { readonly url: string },
  project: {
    readonly agent?: string;
    /** The key omega dev is started with. */
    readonly start?: string;
    /** More of the shell omega dev is started from. */
    readonly shell?: Readonly<Record<string, string>>;
    /** `env` of omega.studio.json, and of its entry. */
    readonly env?: Readonly<Record<string, string>>;
    readonly entryEnv?: Readonly<Record<string, string>>;
  } = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "omega-session-key-worker-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, "omega.studio.json"),
    JSON.stringify({
      name: "desk",
      ...(project.env === undefined ? {} : { env: project.env }),
      entries: [
        {
          id: "desk",
          kind: "agent",
          module: "./agent.mjs",
          export: "desk",
          ...(project.entryEnv === undefined ? {} : { env: project.entryEnv }),
        },
      ],
    }),
  );
  await mkdir(join(root, "node_modules/@omega"), { recursive: true });
  await symlink(
    await realpath(fileURLToPath(new URL("../../../core", import.meta.url))),
    join(root, "node_modules/@omega/core"),
    "dir",
  );
  await writeFile(join(root, "agent.mjs"), project.agent ?? DESK);
  const env = {
    HOME: root,
    TMPDIR: root,
    LANG: "C",
    OMEGA_HOME: root,
    OMEGA_FI_TRACING: "off",
    OPENAI_BASE_URL: model.url,
    ...(project.start === undefined ? {} : { OPENAI_API_KEY: project.start }),
    ...project.shell,
  };
  const host = await StudioWorkerHost.start({
    target: { kind: "project", path: root },
    root,
    env,
    workerEntry: fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url)),
    typescript: { loader: "none", execArgv: [] },
  });
  cleanups.push(() => host.close());
  const devStore = await StudioDevStore.open({ location: join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const sessionKeys = new StudioSessionKeys({
    env: { ...env },
    apply: (values, options) => host.applySessionEnv(values, options),
  });
  const server = await startStudioServer({ dev: host, devStore, sessionKeys });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(
      `${server.url}/studio/v1${route}`,
      withStudioToken(server.token, {
        method,
        signal: AbortSignal.timeout(20_000),
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      }),
    );
    return { status: res.status, text: await res.text() };
  };
  return {
    host,
    sessionKeys,
    call,
    run: async (input = "Where is my order?") =>
      (await call("POST", "/runs", { entry: "desk", input })).text,
  };
}

it("a key given, replaced and forgotten in the page counts from the next run on, in the worker that runs", async () => {
  const model = await modelServer();
  const { host, sessionKeys, run } = await dev(model);
  const openai = studioProvider("openai")!;
  const worker = host.info().pid;
  expect(await run()).toContain("No API key for openai");
  expect(model.take(), "nothing is sent without a key").toEqual([]);

  await sessionKeys.give(openai, "made-up-1");
  expect(await run()).toContain("It ships Thursday.");
  await sessionKeys.give(openai, "made-up-2");
  expect(await run()).toContain("It ships Thursday.");
  expect(model.take()).toEqual(["POST /v1/responses made-up-1", "POST /v1/responses made-up-2"]);
  expect(host.info().pid, "no worker was started again").toBe(worker);

  // The project loaded again (a file save) while the key is there: forgetting it still stops it.
  await host.reload(["agent.mjs"]);
  expect(await run()).toContain("It ships Thursday.");
  model.take();
  await sessionKeys.forget(openai);
  expect(await run()).toContain("No API key for openai");
  expect(model.take(), "a forgotten key is not sent").toEqual([]);
}, 60_000);

it.each([
  ["with a key from the start", "start-key"],
  ["with none from the start", undefined],
])(
  "no customer's call goes out with another key, %s, while keys come and go in the page",
  async (_name, start) => {
    const model = await modelServer();
    const { sessionKeys, run } = await dev(model, {
      agent: CUSTOMERS,
      ...(start === undefined ? {} : { start }),
    });
    const openai = studioProvider("openai")!;
    /** The key each of these customers' messages was sent with; undefined: nothing was sent. */
    const sent = async (...customers: readonly string[]) => {
      const keys: Record<string, (string | undefined)[]> = {};
      for (const customer of customers) {
        await run(`customer ${customer} asks`);
        const asked = model.take().map((line) => line.replace("POST /v1/responses ", ""));
        expect(asked.length, customer).toBeLessThan(2);
        (keys[customer] ??= []).push(asked[0]);
      }
      return keys;
    };
    const own = (customer: string, times: number) =>
      Array.from({ length: times }, () => `customer-key-${customer}`);

    // b made its provider last, so b's key stands in the variable when the first key is given.
    expect(await sent("shared", "a", "b")).toEqual({
      shared: [start],
      a: own("a", 1),
      b: own("b", 1),
    });
    for (const key of ["page-key-1", "page-key-2"]) {
      await sessionKeys.give(openai, key);
      const late = `c${key.at(-1)}`;
      expect(await sent("a", "b", late, "shared", "a", "b", late)).toEqual({
        a: own("a", 2),
        b: own("b", 2),
        [late]: own(late, 2),
        shared: [key],
      });
    }
    await sessionKeys.forget(openai);
    expect(
      await sent("a", "b", "c1", "c2", "shared", "d", "a", "b", "c1", "c2", "shared", "d"),
    ).toEqual({
      a: own("a", 2),
      b: own("b", 2),
      c1: own("c1", 2),
      c2: own("c2", 2),
      d: own("d", 2),
      shared: [start, start],
    });
  },
  60_000,
);

/** An agent whose model answers with the name of the key file that core finds for Vertex AI now. */
const FILE_NAMED = `
    import { basename } from "node:path";
    import { agent, createOmega, resolveVertexCredentialsPath } from "@omega/core";
    const provider = { id: "named", supports: ["text"], generate: async () => ({ content: "uses " + basename(resolveVertexCredentialsPath() ?? "no file") }) };
    export const desk = agent({ id: "desk", name: "Desk", instructions: "Help.", model: "named", memory: false });
    export const app = (studio) => createOmega({ agents: [desk], ...studio, providers: [provider] });
  `;

it.each([
  ["none of its variables set", {}, "no file"],
  ["OMEGA_VERTEX_CREDS set", { OMEGA_VERTEX_CREDS: "/keys/shell.json" }, "shell.json"],
  ["OMEGA_VERTEX_SA set", { OMEGA_VERTEX_SA: "/keys/shell.json" }, "shell.json"],
  [
    "GOOGLE_APPLICATION_CREDENTIALS set",
    { GOOGLE_APPLICATION_CREDENTIALS: "/keys/shell.json" },
    "shell.json",
  ],
] as const)(
  "a Vertex AI key file given in the page counts from the next run on, with %s in the shell, until it is forgotten",
  async (_name, shell, before) => {
    const { host, sessionKeys, run } = await dev(await modelServer(), { agent: FILE_NAMED, shell });
    const vertex = studioProvider("vertex")!;
    expect(await run()).toContain(`uses ${before}`);
    await sessionKeys.give(vertex, "/keys/given.json");
    expect(await run()).toContain("uses given.json");
    await host.reload(["agent.mjs"]);
    expect(await run()).toContain("uses given.json");
    await sessionKeys.forget(vertex);
    expect(await run()).toContain(`uses ${before}`);
    await host.reload(["agent.mjs"]);
    expect(await run()).toContain(`uses ${before}`);
  },
  60_000,
);

it.each([
  ["the project", "env"],
  ["its entry", "entryEnv"],
])(
  "forgetting a key gives back the one omega.studio.json names for %s",
  async (_name, where) => {
    const model = await modelServer();
    const { host, sessionKeys, run } = await dev(model, {
      [where]: { OPENAI_API_KEY: "project-key" },
    });
    const openai = studioProvider("openai")!;
    const sent = async () => {
      await run();
      return model.take();
    };
    expect(await sent()).toEqual(["POST /v1/responses project-key"]);
    await sessionKeys.give(openai, "page-key");
    expect(await sent()).toEqual(["POST /v1/responses page-key"]);
    await sessionKeys.forget(openai);
    expect(await sent()).toEqual(["POST /v1/responses project-key"]);
    // A worker started while the page's key counts (a file save) never had the project's own in its environment.
    await sessionKeys.give(openai, "page-key");
    await host.reload(["agent.mjs"]);
    expect(await sent()).toEqual(["POST /v1/responses page-key"]);
    await sessionKeys.forget(openai);
    expect(await sent()).toEqual(["POST /v1/responses project-key"]);
    await host.reload(["agent.mjs"]);
    expect(await sent()).toEqual(["POST /v1/responses project-key"]);
  },
  60_000,
);
