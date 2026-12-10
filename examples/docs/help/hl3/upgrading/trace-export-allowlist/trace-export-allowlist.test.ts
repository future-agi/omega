// The upgrade pair for the export's new default: toOpenTelemetryGenAIExport keeps only the event-data
// keys on OTEL_SPAN_ATTRIBUTE_ALLOWLIST, so free text such as a memory query is no longer in the body
// code posts. before.ts is code written for the old behaviour; after.ts passes eventDataAllowlist:
// "all". The injected fetch keeps each request body, so nothing leaves the process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";

function capture() {
  const bodies: string[] = [];
  const send = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(String(init?.body));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  return { bodies, send };
}

test("before.ts: the export keeps the memory.recalled count but not its query", async () => {
  const { bodies, send } = capture();
  await before("http://127.0.0.1:4318/v1/traces", send);
  assert.equal(bodies.length, 1);
  assert.match(bodies[0]!, /memory\.recalled/);
  assert.match(bodies[0]!, /"count":1/);
  assert.doesNotMatch(bodies[0]!, /Where is order A-1042\?/);
});

test("after.ts: with eventDataAllowlist \"all\" the query is sent again", async () => {
  const { bodies, send } = capture();
  await after("http://127.0.0.1:4318/v1/traces", send);
  assert.match(bodies[0]!, /Where is order A-1042\?/);
});
