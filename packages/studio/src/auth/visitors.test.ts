// The visitors' door of a real server: a stand-in for the tunnel program asks over loopback, with the server's own host name and
// with whatever else a sender may claim. It walks every route of the server with every method: what the list names is open to look
// at, everything else is refused in one sentence before it is read, and nothing of the person's is changed.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { w5Project } from "../../e2e/run-protocol-project.js";
import { STUDIO_ROUTES } from "../routes/index.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import {
  OPEN_TO_VISITORS,
  VISITOR_DOOR,
  VISITOR_NO_KEY,
  VISITOR_PORT,
  VISITOR_REFUSAL,
} from "./visitors.js";

const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TUNNEL_PAGE = "https://made-up-name.trycloudflare.com";
const REASON = "made-up-reason at /somebody/project";
const METHODS = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"];
/** What omega dev answers in front of Studio's own routes (dev-start.ts `beforeRoutes`), and the switch for usage data. */
const IN_FRONT = [
  "/studio/v1/crons",
  "/studio/v1/crons/search",
  "/studio/v1/crons/one/run",
  "/studio/v1/threads/one/crons",
  "/studio/v1/store/items",
  "/studio/v1/store/items/search",
  "/studio/v1/deployments",
  "/studio/v1/deployments/one/stop",
  "/api/telemetry/toggle",
  "/api/telemetry/events",
  "/a-route-of-tomorrow",
];
let dir: string;
let store: StudioDevStore;
let server: StudioServerHandle;
let gate: { open(): void };
let runId: string;
let threadId: string;
/** What reached the routes in front of Studio's own. */
const reached: string[] = [];

/** The port of the visitors' door, as omega dev reads it off the handle. */
const portOf = (handle: object) =>
  (handle as Readonly<Record<symbol, unknown>>)[VISITOR_PORT] as number | undefined;

interface Answer {
  readonly status: number;
  readonly text: string;
}
function ask(
  port: number,
  method: string,
  route: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<Answer> {
  const text = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: route,
        headers: {
          authorization: `Bearer ${server.token}`,
          ...(text === undefined
            ? {}
            : { "content-type": "application/json", "content-length": Buffer.byteLength(text) }),
          ...headers,
        },
      },
      (res) => {
        let said = "";
        const done = () => {
          clearTimeout(timer);
          resolve({ status: res.statusCode ?? 0, text: said });
          req.destroy();
        };
        // A stream stays open: what it began with is the answer.
        const timer = setTimeout(done, 400);
        res.on("data", (part: Buffer) => {
          said += part.toString("utf8");
        });
        res.on("end", done);
      },
    );
    req.on("error", reject);
    req.end(text);
  });
}
const own = async (method: string, route: string, body?: unknown, headers = {}) =>
  JSON.parse((await ask(server.port, method, route, headers, body)).text) as Record<
    string,
    unknown
  >;
const door = (method: string, route: string, headers = {}, body?: unknown) =>
  ask(portOf(server)!, method, route, headers, body);
const refused = (answer: Answer) => answer.status === 403 && answer.text.includes(VISITOR_REFUSAL);
const statusOf = async (id: string) => (await own("GET", `/studio/v1/runs/${id}`)).status;

beforeAll(async () => {
  mkdirSync(SCRATCH, { recursive: true });
  dir = mkdtempSync(path.join(SCRATCH, "visitors-"));
  store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const made = w5Project(dir);
  gate = made.gate;
  const broken = {
    id: "broken",
    kind: "workflow",
    label: "Broken",
    source: { module: "./broken.ts", export: "workflow" },
    loadError: { code: "module_failed", message: REASON, hint: REASON },
  } as const;
  server = await startStudioServer({
    project: { ...made.project, entries: [...made.project.entries, broken] },
    devStore: store,
    allowOrigins: [TUNNEL_PAGE],
    [VISITOR_DOOR]: true,
    beforeRoutes: (req, res, pathname) => {
      if (!/\/crons|\/deployments|\/store\/|tomorrow/.test(pathname)) return false;
      reached.push(`${req.method} ${pathname}`);
      req.resume();
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
      return true;
    },
  });
  threadId = (await own("POST", "/studio/v1/threads", { entryId: "talk" })).id as string;
  const run = await own("POST", `/studio/v1/threads/${threadId}/runs`, {
    input: { prompt: "hello" },
  });
  runId = (run.id ?? run.runId) as string;
});
afterAll(async () => {
  gate.open();
  await server.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const real = (route: string) =>
  route
    .replace("{runId}", runId)
    .replace("{threadId}", threadId)
    .replace("{entryId}", "talk")
    .replace(/\{[A-Za-z]+\}/g, "one");

describe("the visitors' door", () => {
  it("is a listener of its own, only when it is asked for, and names only routes that are there", () => {
    expect(portOf(server)).toBeGreaterThan(0);
    expect(portOf(server)).not.toBe(server.port);
    const routes = new Set(STUDIO_ROUTES.map((route) => `${route.method} ${route.path}`));
    for (const open of OPEN_TO_VISITORS) expect(routes.has(open), open).toBe(true);
    // One request that is no GET is open: it counts threads.
    expect([...OPEN_TO_VISITORS].filter((open) => !open.startsWith("GET "))).toEqual([
      "POST /studio/v1/threads/count",
    ]);
  });

  it("refuses every route and method the list does not name, whoever the sender claims to be, and changes nothing", async () => {
    const lists = [
      "/studio/v1/runs",
      "/studio/v1/threads",
      "/studio/v1/receipts",
      "/studio/v1/prices",
    ];
    const before = await Promise.all(lists.map((route) => own("GET", route)));
    const senders: readonly Record<string, string>[] = [
      {},
      { origin: TUNNEL_PAGE, "x-forwarded-for": "203.0.113.7" },
      {
        origin: `http://127.0.0.1:${portOf(server)}`,
        host: `127.0.0.1:${portOf(server)}`,
        "x-forwarded-for": "127.0.0.1",
      },
    ];
    const templates = [...new Set([...STUDIO_ROUTES.map((route) => route.path), ...IN_FRONT])];
    const wrong: string[] = [];
    let asked = 0;
    for (const template of templates) {
      for (const method of METHODS) {
        if (OPEN_TO_VISITORS.has(`${method} ${template}`)) continue;
        // A path can also be one that an open route takes ("GET /runs/stream" is a run called stream): that one only looks.
        const other = STUDIO_ROUTES.find(
          (route) =>
            route.method === method &&
            new RegExp(`^${route.path.replace(/\{[A-Za-z]+\}/g, "[^/]+")}$`).test(real(template)),
        );
        if (other !== undefined && OPEN_TO_VISITORS.has(`${method} ${other.path}`)) continue;
        for (const headers of senders) {
          asked += 1;
          const answer = await door(
            method,
            real(template),
            headers,
            ["POST", "PUT", "PATCH"].includes(method) ? {} : undefined,
          );
          const said = method === "HEAD" ? answer.status === 403 : refused(answer);
          if (!said) wrong.push(`${answer.status} ${method} ${template}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(asked).toBeGreaterThan(3_000);
    expect(reached).toEqual([]);
    expect(await Promise.all(lists.map((route) => own("GET", route)))).toEqual(before);
  }, 120_000);

  it("opens what the list names, and asks for the key like everybody", async () => {
    for (const open of OPEN_TO_VISITORS) {
      const [method, template] = open.split(" ") as [string, string];
      const body = method === "POST" ? {} : undefined;
      const answer = await door(method, real(template), {}, body);
      expect(refused(answer), open).toBe(false);
      expect(answer.status, open).toBeLessThan(500);
      const keyless = await door(method, real(template), { authorization: "Bearer wrong" }, body);
      expect([200, 401, 404, 503], open).toContain(keyless.status);
      if (template.startsWith("/studio/v1/") && !/openapi|shared/.test(template))
        expect(keyless.status, open).toBe(401);
    }
    expect((await door("GET", "/api/telemetry/status")).status).toBe(200);
    for (const route of [
      "/studio/v1/entries",
      `/studio/v1/runs/${runId}`,
      `/studio/v1/threads/${threadId}/chat`,
    ])
      expect((await door("GET", route)).status, route).toBe(200);
  }, 60_000);

  it("tells a visitor with an old key whom to ask, and who runs omega dev where the key is", async () => {
    for (const authorization of ["Bearer wrong", ""]) {
      const answer = await door("GET", "/studio/v1/info", { authorization });
      expect(answer.status).toBe(401);
      expect(answer.text).toContain(VISITOR_NO_KEY);
      expect(answer.text).not.toMatch(/studio\.key|OMEGA_|echo/);
      const mine = await ask(server.port, "GET", "/studio/v1/info", { authorization });
      expect(mine.status).toBe(401);
      expect(mine.text).toContain(".omega/studio.key");
    }
  });

  it("refuses the terminal chats and a stop on leaving, and a connection that is more than requests", async () => {
    for (const route of [
      "/studio/v1/runs?include=chat",
      `/studio/v1/threads/${threadId}/stream?cancelOnDisconnect=true`,
      `/studio/v1/threads/${threadId}/stream?cancelOnDisconnect=false`,
    ])
      expect(refused(await door("GET", route)), route).toBe(true);
    for (const first of [
      "GET /studio/v1/runs HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
      "CONNECT 127.0.0.1:1 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
    ]) {
      const said = await new Promise<string>((resolve) => {
        const socket = connect(portOf(server)!, "127.0.0.1", () => socket.write(first));
        let text = "";
        socket.on("data", (part) => {
          text += part.toString("utf8");
        });
        socket.on("error", () => undefined);
        socket.on("close", () => resolve(text));
      });
      expect(said).toBe("");
    }
  });

  it("says nothing of this machine: no place of the store, no worker, no reason why an agent did not load", async () => {
    const info = JSON.parse((await door("GET", "/studio/v1/info")).text) as Record<string, unknown>;
    expect(info).toMatchObject({
      sharedLink: true,
      worker: null,
      store: { location: null, deletesRuns: false },
    });
    expect(info.store).not.toHaveProperty("retention");
    for (const does of [
      "deploy",
      "source-edit",
      "model-keys",
      "cancel",
      "resume",
      "fork",
      "samples",
      "presets",
    ])
      expect(info.capabilities).not.toContain(does);
    const here = await own("GET", "/studio/v1/info");
    expect(here).not.toHaveProperty("sharedLink");
    expect(here.store).toMatchObject({
      location: path.join(dir, "studio.sqlite"),
      retention: { maxAgeDays: 30 },
    });
    for (const route of [
      "/studio/v1/entries",
      "/studio/v1/entries/broken",
      "/studio/v1/entries/broken/graph",
    ]) {
      const shown = (await door("GET", route)).text;
      expect(shown, route).toContain("This agent did not load.");
      expect(shown, route).not.toContain("made-up-reason");
      expect((await ask(server.port, "GET", route)).text, route).toContain("made-up-reason");
    }
  });

  it("names no folder of this machine, whatever a run's own words hold, on its page and in its stream; the owner reads them whole", async () => {
    const said = `ENOENT: no such file, open '${dir}/ledger.db' (${homedir()}/notes.txt), not ${dir}-other/x`;
    const talk = (await own("POST", "/studio/v1/threads", { entryId: "talk" })).id as string;
    const run = await own("POST", `/studio/v1/threads/${talk}/runs`, { input: { prompt: said } });
    const id = (run.id ?? run.runId) as string;
    await expect.poll(() => statusOf(id), { timeout: 10_000 }).toBe("succeeded");
    for (const route of [`/studio/v1/runs/${id}`, `/studio/v1/runs/${id}/stream`]) {
      const shown = (await door("GET", route)).text;
      expect(shown, route).toContain("open './ledger.db' (~/notes.txt)");
      expect(shown, route).not.toContain(`${dir}/`);
      expect(shown, route).not.toContain(".-other");
      expect((await ask(server.port, "GET", route)).text, route).toContain(
        `open '${dir}/ledger.db'`,
      );
    }
  });

  it("does not count a visitor as a reader of a run that stops when its last reader leaves", async () => {
    const start = async () => {
      const run = await own(
        "POST",
        "/studio/v1/runs",
        { entry: "slow", input: { prompt: "go" }, onDisconnect: "cancel" },
        { prefer: "respond-async" },
      );
      return (run.id ?? run.runId) as string;
    };
    const watched = await start();
    expect((await door("GET", `/studio/v1/runs/${watched}/stream`)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await statusOf(watched)).toBe("running");
    // The person's own reader still does what it did.
    await ask(server.port, "GET", `/studio/v1/runs/${watched}/stream`);
    await expect.poll(() => statusOf(watched), { timeout: 5_000 }).toBe("cancelled");
  }, 30_000);
});

it("a server without the option has no second listener", async () => {
  const folder = mkdtempSync(path.join(SCRATCH, "visitors-none-"));
  const kept = await StudioDevStore.open({ location: path.join(folder, "studio.sqlite") });
  const made = w5Project(folder);
  const plain = await startStudioServer({ project: made.project, devStore: kept });
  expect(portOf(plain)).toBeUndefined();
  made.gate.open();
  await plain.close();
  kept.close();
  rmSync(folder, { recursive: true, force: true });
});
