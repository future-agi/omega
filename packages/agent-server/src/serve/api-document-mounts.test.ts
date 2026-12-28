// The API document holds the routes that a mount answers beside Studio's own: a schedule's list, search, count, read and Run
// now, and the keyed store. Every one is called on omega dev's handler here, and each answer is checked against the document.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { StudioDevStore, type StudioProject } from "@omega/studio";
import { checkResponse, studioOpenApiDocument } from "@omega/studio-protocol";
import { serveDevRoutes, type ServeDevRoutes } from "./dev-routes.js";
import { LANGGRAPH_ROUTES } from "./mounts/langgraph/translate.js";

const document = studioOpenApiDocument();
const paths = document.paths as Record<string, Record<string, unknown>>;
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
  const project = {
    name: "p",
    entries: [{ id: "support", label: "Support", kind: "workflow" }],
  } as unknown as StudioProject;
  // Nothing listens on port 9: a Run now is refused as a run that could not be started.
  const routes = serveDevRoutes({
    devStore: store,
    project: () => project,
    studio: { host: "127.0.0.1", port: 9, token: "document-fixture-token" },
    crons: { tickMs: 60_000 },
  });
  const server = createServer((req, res) => {
    void routes
      .handle(req, res, new URL(req.url ?? "/", "http://127.0.0.1").pathname)
      .then((answered) => {
        if (!answered) {
          res.writeHead(404);
          res.end();
        }
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  opened.push({ server, routes, store });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("the API document and the routes of a mount", () => {
  it("holds every cron and store route, and what each answers", async () => {
    const url = await listen();
    const wrong: string[] = [];
    const call = async (
      method: string,
      path: string,
      status: number,
      body?: unknown,
    ): Promise<unknown> => {
      const answer = await fetch(url + path, {
        method,
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
      const text = await answer.text();
      expect(answer.status, `${method} ${path} ${text}`).toBe(status);
      const check = checkResponse(
        document,
        method.toLowerCase(),
        path,
        answer.status,
        (answer.headers.get("content-type") ?? "").split(";")[0]!,
        text,
      );
      if (!check.ok) wrong.push(`${method} ${path} ${status} ${JSON.stringify(check.violations)}`);
      return JSON.parse(text) as unknown;
    };
    const cron = (await call("POST", "/studio/v1/crons", 201, {
      schedule: "0 0 1 1 *",
      entry: "support",
      input: {},
      metadata: { team: "a" },
    })) as { id: string };
    await call("GET", "/studio/v1/crons", 200);
    await call("GET", `/studio/v1/crons/${cron.id}`, 200);
    await call("GET", "/studio/v1/crons/none", 404);
    await call("POST", "/studio/v1/crons/search", 200, { entry: "support" });
    await call("POST", "/studio/v1/crons/search", 200, {
      select: ["schedule", "metadata", "updatedAt"],
    });
    await call("POST", "/studio/v1/crons/search", 400, { colour: "red" });
    await call("POST", "/studio/v1/crons/count", 200, { paused: false });
    await call("POST", "/studio/v1/crons/count", 400, { limit: 1 });
    await call("POST", `/studio/v1/crons/${cron.id}/run`, 400, { now: true });
    await call("POST", "/studio/v1/crons/none/run", 404);
    await call("PUT", "/studio/v1/store/items", 200, {
      namespace: ["users", "ada"],
      key: "likes",
      value: { food: "soup" },
      ttlSeconds: 60,
      index: ["food"],
    });
    await call("PUT", "/studio/v1/store/items", 400, {
      namespace: ["users"],
      key: "likes",
      value: 1,
    });
    const item = (key: string) =>
      `/studio/v1/store/items?${new URLSearchParams({ namespace: JSON.stringify(["users", "ada"]), key })}`;
    await call("GET", item("likes"), 200);
    await call("GET", item("none"), 404);
    await call("POST", "/studio/v1/store/items/search", 200, { namespace: ["users", "ada"] });
    await call("POST", "/studio/v1/store/items/search", 200, {
      namespace_prefix: ["users"],
      query: "soup",
    });
    await call("POST", "/studio/v1/store/items/search", 400, { namespace: ["users"], limit: 0 });
    expect(await call("POST", "/studio/v1/store/namespaces", 200, {})).toEqual([["users", "ada"]]);
    await call("DELETE", item("likes"), 200);
    await call("DELETE", item("likes"), 404);
    expect(wrong).toEqual([]);
  });

  it("holds every Studio route that the LangGraph routes name", () => {
    const shape = (path: string) => path.replace(/\{[^}]+\}/g, "{}");
    const known = new Set(
      Object.entries(paths).flatMap(([path, methods]) =>
        Object.keys(methods).map((method) => `${method.toUpperCase()} ${shape(path)}`),
      ),
    );
    expect(
      LANGGRAPH_ROUTES.map((route) => `${route.studioMethod} ${shape(route.studioPath)}`).filter(
        (route) => !known.has(route),
      ),
    ).toEqual([]);
  });

  it("says which fields a store and a cron search take", () => {
    const body = (path: string, method: string) =>
      (paths[path]?.[method] as { requestBody: { content: Record<string, { schema: unknown }> } })
        .requestBody.content["application/json"]!.schema;
    expect(body("/studio/v1/store/items", "put")).toEqual({
      $ref: "#/components/schemas/StudioKeyedStoreItemPut",
    });
    expect(body("/studio/v1/crons/search", "post")).toEqual({
      $ref: "#/components/schemas/StudioCronSearchRequest",
    });
  });
});
