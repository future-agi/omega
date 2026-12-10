import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const ITEMS = "/studio/v1/store/items";
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));

it("treats underscore and percent in policy ceilings as literal namespace segments", async () => {
  await mkdir(SCRATCH, { recursive: true });
  const directory = await mkdtemp(path.join(SCRATCH, "literal-store-prefix-"));
  const handles = new Set<AgentServerHandle>();
  const storePath = path.join(directory, "store.sqlite");
  const start = async (extra: Partial<AgentServerOptions> = {}) => {
    const token = mintServeToken();
    const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath,
      env: { ...process.env, OMEGA_RUN_SOURCE: "check" }, ...extra });
    handles.add(handle);
    const call = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(handle.url + route, { method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any };
    };
    return { handle, call };
  };
  const url = (namespace: string[]) => `${ITEMS}?${new URLSearchParams({ namespace: JSON.stringify(namespace), key: "row" })}`;
  const sorted = (namespaces: string[][]) => namespaces.map(namespace => JSON.stringify(namespace)).sort();
  try {
    const seed = await start();
    for (const segment of ["a_b", "aXb", "a%", "aZ"]) {
      for (const namespace of [[segment], [segment, "child"]]) {
        expect((await seed.call("PUT", ITEMS, { namespace, key: "row", value: { segment } })).status).toBe(200);
      }
    }
    await seed.handle.close();
    handles.delete(seed.handle);
    for (const [owner, foreign] of [["a_b", "aXb"], ["a%", "aZ"]] as const) {
      const scoped = await start({
        authenticate: () => ({ kind: "user", id: owner, attributes: { storeNamespacePrefix: [owner] } }),
        storePolicy: () => ({ namespacePrefix: [owner] })
      });
      expect((await scoped.call("GET", url([owner]))).status).toBe(200);
      expect((await scoped.call("GET", url([owner, "child"]))).status).toBe(200);
      expect((await scoped.call("GET", url([foreign]))).status).toBe(404);
      expect((await scoped.call("PUT", ITEMS, { namespace: [foreign], key: "row", value: { changed: true } })).status).toBe(404);
      expect((await scoped.call("DELETE", url([foreign]))).status).toBe(404);
      const search = await scoped.call("POST", `${ITEMS}/search`, { namespace_prefix: [] });
      expect(search.status).toBe(200);
      expect(sorted(search.body.items.map((item: { namespace: string[] }) => item.namespace)))
        .toEqual(sorted([[owner], [owner, "child"]]));
      const listing = await scoped.call("POST", "/studio/v1/store/namespaces", {});
      expect(listing.status).toBe(200);
      expect(sorted(listing.body)).toEqual(sorted([[owner], [owner, "child"]]));
      await scoped.handle.close();
      handles.delete(scoped.handle);
    }
  } finally {
    for (const handle of handles) await handle.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);
