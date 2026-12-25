// What a project prints, from its worker process to `GET /studio/v1/dev/output`: a real worker, a real server, no model.
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  StudioClient,
  type StudioContentLane,
  type StudioOutputEvent,
} from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioWorkerHost } from "./host.js";

const SECRET = "warehouse-pass-81c2f7";
const ENTRY = `
import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep } from "@omega/core";
console.log("loading with " + process.env.WAREHOUSE_PASS);
const pack = tool({ name: "pack", description: "Pack an order.", inputSchema: { type: "object", properties: { order: {} } },
  execute: async ({ order }) => {
    console.log("packing " + order);
    process.stdout.write("pass " + process.env.WAREHOUSE_PASS.slice(0, 9));
    await new Promise((resolve) => setTimeout(resolve, 30));
    process.stdout.write(process.env.WAREHOUSE_PASS.slice(9) + " used\\n");
    console.error("shelf is almost empty");
    return { packed: order };
  } });
export const workflow = defineWorkflow({ id: "pack", name: "Pack", steps: [inputStep("input"), toolStep("pack", pack, { arguments: { order: "{{input.order}}" } }), outputStep("final")] });
export const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
`;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(
  options: {
    readonly contentLane?: StudioContentLane;
    readonly mode?: "dev" | "serve";
    readonly allowOrigins?: readonly string[];
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-studio-output-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    path.join(root, "omega.studio.json"),
    JSON.stringify({
      name: "warehouse",
      env: { WAREHOUSE_PASS: SECRET },
      entries: [{ id: "pack", kind: "workflow", module: "./pack.mjs", export: "workflow" }],
    }),
  );
  await writeFile(path.join(root, "pack.mjs"), ENTRY);
  await mkdir(path.join(root, "node_modules/@omega"), { recursive: true });
  await symlink(
    await realpath(fileURLToPath(new URL("../../../core", import.meta.url))),
    path.join(root, "node_modules/@omega/core"),
    "dir",
  );
  const terminal: string[] = [];
  for (const pipe of [process.stdout, process.stderr])
    vi.spyOn(pipe, "write").mockImplementation((chunk) => {
      terminal.push(String(chunk));
      return true;
    });
  const contentLane = options.contentLane ?? "local";
  const host = await StudioWorkerHost.start({
    target: { kind: "project", path: root },
    root,
    contentLane: contentLane !== "off",
    workerEntry: fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url)),
    typescript: { loader: "none", execArgv: [] },
    env: { HOME: root, TMPDIR: root, LANG: "C" },
  });
  cleanups.push(() => host.close());
  expect(host.project.entries[0]?.loadError).toBeUndefined();
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({
    dev: host,
    devStore,
    contentLane,
    ...(options.allowOrigins === undefined ? {} : { allowOrigins: options.allowOrigins }),
    ...(options.mode === "serve"
      ? { identity: { mode: "serve", deployment: null, authHandlers: false } as const }
      : {}),
  });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const refusal = async (query = "", headers: Record<string, string> = {}) => {
    const response = await fetch(`${server.url}/studio/v1/dev/output${query}`, {
      headers: { authorization: `Bearer ${server.token}`, ...headers },
      signal: AbortSignal.timeout(5_000),
    });
    return [response.status, ((await response.json()) as { error: { code: string } }).error.code];
  };
  /** Follows the output and collects it until `stop`. */
  const follow = (lastEventId?: string) => {
    const lines: StudioOutputEvent[] = [],
      ids: string[] = [],
      controller = new AbortController();
    let replayed = -1;
    client.streamDevOutput({
      signal: controller.signal,
      ...(lastEventId === undefined ? {} : { lastEventId }),
      onFrame: ({ id, event, data }) => {
        if (event === "studio.output") {
          lines.push(JSON.parse(data) as StudioOutputEvent);
          ids.push(String(id));
        }
        if (event === "studio.replayed") replayed = lines.length;
      },
    });
    cleanups.push(() => controller.abort());
    return { lines, ids, replayed: () => replayed };
  };
  return { client, server, terminal, refusal, follow };
}

// Each test starts one or two workers.
describe("the output of a project", { timeout: 60_000 }, () => {
  it("is there line by line with its pipe and the run that was going on, without the project's secret; the terminal gets it as before", async () => {
    const { client, terminal, follow } = await setup();
    const seen = follow();
    await vi.waitFor(() => expect(seen.replayed()).toBeGreaterThanOrEqual(0), 5_000);
    const run = await client.run({ entry: "pack", input: { order: "A-7" } });
    expect(run.status).toBe("succeeded");
    await vi.waitFor(
      () => expect(seen.lines.some(({ text }) => text.includes("almost empty"))).toBe(true),
      5_000,
    );
    const lines = seen.lines.map(({ stream, text, runs }) => [stream, text, runs]);
    expect(lines).toContainEqual(["stdout", "loading with [redacted]", []]);
    expect(lines).toContainEqual(["stdout", "packing A-7", [run.id]]);
    expect(lines).toContainEqual(["stdout", "pass [redacted] used", [run.id]]);
    expect(lines).toContainEqual(["stderr", "shelf is almost empty", [run.id]]);
    expect(JSON.stringify(seen.lines)).not.toContain(SECRET);
    // The terminal is the person's own: every byte, as before.
    expect(terminal.join("")).toContain(`loading with ${SECRET}\n`);
    expect(terminal.join("")).toContain("packing A-7\n");

    const second = follow(seen.ids[0]);
    await vi.waitFor(() => expect(second.replayed()).toBe(seen.lines.length - 1), 5_000);
    expect(second.ids).toEqual(seen.ids.slice(1));
    expect((await client.info()).capabilities).toContain("dev-output");
  });

  it("is refused without the login, to a page of another origin, also one that omega dev allows, and with a query", async () => {
    const { refusal } = await setup({ allowOrigins: ["https://app.example.com"] });
    expect(await refusal("", { authorization: "" })).toEqual([401, "unauthorized"]);
    expect(await refusal("", { authorization: "Bearer something-else" })).toEqual([
      401,
      "unauthorized",
    ]);
    expect(await refusal("", { origin: "https://elsewhere.example" })).toEqual([
      403,
      "origin_forbidden",
    ]);
    expect(await refusal("", { origin: "https://app.example.com" })).toEqual([
      403,
      "origin_forbidden",
    ]);
    expect(await refusal("?run=1")).toEqual([400, "invalid_request"]);
  });

  it("is refused to a page on another machine that a tunnel or a proxy lets in, not to one here behind a proxy", async () => {
    const { server, refusal } = await setup();
    for (const name of ["x-forwarded-for", "x-real-ip", "cf-connecting-ip"])
      expect(await refusal("", { [name]: "203.0.113.7" })).toEqual([403, "host_forbidden"]);
    expect(await refusal("", { "x-forwarded-for": "203.0.113.7, 127.0.0.1" })).toEqual([
      403,
      "host_forbidden",
    ]);
    expect(await refusal("", { forwarded: "for=203.0.113.7" })).toEqual([403, "host_forbidden"]);
    const controller = new AbortController();
    cleanups.push(() => controller.abort());
    const here = await fetch(`${server.url}/studio/v1/dev/output`, {
      headers: { authorization: `Bearer ${server.token}`, "x-forwarded-for": "127.0.0.1" },
      signal: controller.signal,
    });
    expect(here.status).toBe(200);
  });

  it("is not kept with content capture off, nor by omega serve, and neither says it can", async () => {
    const off = await setup({ contentLane: "off" });
    expect(await off.refusal()).toEqual([409, "content_lane_off"]);
    expect((await off.client.info()).capabilities).not.toContain("dev-output");
    const served = await setup({ mode: "serve" });
    expect(await served.refusal()).toEqual([409, "worker_unavailable"]);
  });
});
