// serveDevRoutes, omega dev's cron and keyed store routes: every body it sends passes the redactor Studio hands it, so a
// stored value echoing a session key or env value is masked as every other dev body is. A real HTTP listener over an
// in-memory dev store; the cron loop runs but nothing is scheduled.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { StudioDevStore, type StudioProject } from "@omega/studio";
import { serveDevRoutes, type ServeDevRoutes } from "./dev-routes.js";

const SECRET = "sk-dev-routes-synthetic-secret";
const opened: Array<{ server: Server; routes: ServeDevRoutes; store: StudioDevStore }> = [];
afterEach(async () => {
  for (const item of opened.splice(0)) {
    await item.routes.stop();
    await new Promise<void>((resolve) => item.server.close(() => resolve()));
    item.store.close();
  }
});

async function listen(): Promise<string> {
  const store = await StudioDevStore.open({ location: ":memory:" });
  const routes = serveDevRoutes({ devStore: store, project: () => ({ entries: [] }) as unknown as StudioProject,
    studio: { host: "127.0.0.1", port: 9, token: "dev-routes-fixture-token" }, crons: { tickMs: 1_000 } });
  const redact = (value: unknown) => JSON.parse(JSON.stringify(value).split(SECRET).join("[redacted]")) as unknown;
  // Typed as Studio's beforeRoutes calls it (with its redactor).
  const handle: (req: IncomingMessage, res: ServerResponse, pathname: string, redact: (value: unknown) => unknown) => Promise<boolean> = routes.handle;
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    void handle(req, res, pathname, redact).then((answered) => { if (!answered) { res.writeHead(404); res.end(); } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  opened.push({ server, routes, store });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("omega dev's cron and keyed store routes", () => {
  it("passes every keyed store body through Studio's redactor", async () => {
    const url = await listen();
    const put = await fetch(`${url}/studio/v1/store/items`, { method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ namespace: ["tools"], key: "config", value: { apiKey: SECRET } }) });
    expect(put.status).toBe(200);
    expect(await put.text()).not.toContain(SECRET);
    const read = await fetch(`${url}/studio/v1/store/items?${new URLSearchParams({ namespace: JSON.stringify(["tools"]), key: "config" })}`);
    const text = await read.text();
    expect(read.status).toBe(200);
    expect(text).not.toContain(SECRET);
    expect(JSON.parse(text)).toMatchObject({ value: { apiKey: "[redacted]" } });
  });

  it("leaves every other path to Studio's routes", async () => {
    const url = await listen();
    expect((await fetch(`${url}/studio/v1/runs`)).status).toBe(404);
  });
});
