// With a service the gate's grants land in the service, it provisions the ancestor nodes, an opaque
// scope id gets a node under org:runtime/team:managed, and an adminActor that is not a super-admin
// is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./service-and-admin-actor.ts";

test("service makes the managed service the one policy authority", async () => {
  assert.deepEqual(await main(), {
    authority: "managed-service",
    serviceSees: true,
    nodes: [
      "org:acme",
      "org:acme/team:ops",
      "org:acme/team:ops/agent:bot",
      "org:runtime",
      "org:runtime/team:managed",
      "org:runtime/team:managed/agent:ticket-4411"
    ],
    refused: "MMS_NOT_ADMIN"
  });
});
