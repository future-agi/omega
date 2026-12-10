// The upgrade pair for OmegaRemoteCapabilityPlane.publish resolving { id }. Nothing changes at run time: before.ts and
// after.ts publish and recall the same capabilities. The break is in TypeScript, in four common shapes, each on a line
// of before.ts with @ts-expect-error: (a) returning the publish from a function typed Promise<void>, or the old
// void | Promise<void>; (b) assigning it to a Promise<void>, a Promise.all typed Promise<void[]> or a then-chain typed
// Promise<void>; (c) a subclass of OmegaRemoteCapabilityPlane that overrides publish as Promise<void> (TS2416); (d) the
// client, or its publish, where your own type says publish resolves nothing (TS2322, TS2345). pnpm docs:typecheck fails
// when an error a directive expects is gone; after.ts fixes each one and compiles.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OmegaRemoteCapabilityPlane,
  capabilityPlaneHandlerToFetch,
  createCapabilityPlaneHttpHandler,
  createInMemoryCapabilityPlane,
  type MultiGoalCapabilityPublished
} from "@omega/core";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";

test("before.ts and after.ts publish and recall the same capabilities: at run time nothing changes", async () => {
  const expected = {
    ids: ["csv-parser", "ini-fix", "json-repair", "jsonl-fix", "md-fix", "sql-fix", "toml-fix", "xml-fix", "yaml-lint"],
    counted: 1
  };
  assert.deepEqual(await before(), expected);
  assert.deepEqual(await after(), expected);
});

test("publish resolves the canonical id: the one the server stored, else the one sent; undefined when it fell back", async () => {
  const server = (authorize?: () => { principal: string; tenantId: string }) =>
    capabilityPlaneHandlerToFetch(
      createCapabilityPlaneHttpHandler(createInMemoryCapabilityPlane(), authorize === undefined
        ? { token: "team-token", tenantId: "acme", authorize: () => ({ tenantId: "acme" }) }
        : { tenantId: "acme", authorize }),
      "http://plane.internal"
    );
  const capability = { id: "json-repair", goalId: "ingest", name: "json-repair", payload: "repair.mjs", fitness: 0.9 };
  const withToken = new OmegaRemoteCapabilityPlane({ baseUrl: "http://plane.internal", token: "team-token", fetch: server() });
  const published: MultiGoalCapabilityPublished | undefined = await withToken.publish(capability);
  assert.deepEqual(published, { id: "json-repair" });
  const asIngest = new OmegaRemoteCapabilityPlane({ baseUrl: "http://plane.internal", fetch: server(() => ({ principal: "ingest", tenantId: "acme" })) });
  assert.deepEqual(await asIngest.publish(capability), { id: "ingest/json-repair" });
  const noToken = new OmegaRemoteCapabilityPlane({ baseUrl: "http://plane.internal", fetch: server() });
  assert.equal(await noToken.publish(capability), undefined);
});
